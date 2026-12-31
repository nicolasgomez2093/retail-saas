package sales

import (
	"context"
	"errors"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"retail-platform/api/internal/modules/auth"
	"retail-platform/api/internal/modules/cash"
	"retail-platform/api/internal/platform/money"

	"github.com/jackc/pgx/v5"
)

// storeCredit is the payment method that uses, or leaves, a customer's balance in favour. It is not money that
// enters or leaves the register.
const storeCredit = "store_credit"

var ErrCreditHolder = errors.New("elegí a qué cliente pertenece el saldo a favor")
var ErrCreditInsufficient = errors.New("el cliente no tiene ese saldo a favor disponible")
var ErrCreditAdjustment = errors.New("indicá un importe mayor que cero y el motivo, de hasta 200 letras")
var ErrCreditOwed = errors.New("la venta tiene fiado sin pagar: primero descontá la devolución de esa deuda")
var ErrVoidCredit = errors.New("el saldo a favor que dejó esta venta ya se usó: no se puede anular")
var ErrCreditSaleCustomer = errors.New("la venta se pagó con el saldo a favor de su cliente: no se puede pasar a otro")

// CustomerCredit is a customer's balance in favour with the movements that make it, newest first.
type CustomerCredit struct {
	Currency string                   `json:"currency"`
	Balance  string                   `json:"balance"`
	Items    []CustomerCreditMovement `json:"items"`
	HasMore  bool                     `json:"hasMore"`
	// CanAdjust: the reader may give or take credit by hand (owner).
	CanAdjust bool `json:"canAdjust"`
}

// CustomerCreditInput gives credit by hand (a raffle, a gift), or takes it away when Remove is set.
type CustomerCreditInput struct {
	StoreID string `json:"storeId"`
	Amount  string `json:"amount"`
	Remove  bool   `json:"remove"`
	Reason  string `json:"reason"`
}

// CustomerCreditMovement: kind is "return" (left from an exchange or return), "sale" (paid a sale), "receivable"
// (paid a fiado), "exchange" (paid the difference of an exchange) or "manual" (given or taken by hand, with its reason and no sale). What goes out is negative.
type CustomerCreditMovement struct {
	Kind       string    `json:"kind"`
	Amount     string    `json:"amount"`
	SaleID     *string   `json:"saleId"`
	SaleNumber *string   `json:"saleNumber"`
	Reason     string    `json:"reason"`
	RecordedBy string    `json:"recordedBy"`
	CreatedAt  time.Time `json:"createdAt"`
}

const creditBalance = `SELECT COALESCE(sum(amount),0.00)::text FROM customer_credit_movements WHERE tenant_id=$1 AND customer_id=$2`

// CustomerCredit reads the balance. Anyone who sells in the store sees it: it is needed to charge.
func (s Service) CustomerCredit(ctx context.Context, actor auth.Identity, storeID, customerID string, limit, offset int) (CustomerCredit, error) {
	if !validID(storeID) || !validID(customerID) || limit < 1 || limit > 100 || offset < 0 || offset > 100000 {
		return CustomerCredit{}, ErrInvalid
	}
	var result CustomerCredit
	err := s.cash.ReadStoreSales(ctx, actor, storeID, func(tx pgx.Tx, _ bool) error {
		err := tx.QueryRow(ctx, `SELECT t.currency_code FROM customers c JOIN tenants t ON t.id=c.tenant_id
			WHERE c.tenant_id=$1 AND c.store_id=$2 AND c.id=$3`, actor.TenantID, storeID, customerID).Scan(&result.Currency)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrCustomerNotFound
		}
		if err != nil {
			return err
		}
		if err := tx.QueryRow(ctx, creditBalance, actor.TenantID, customerID).Scan(&result.Balance); err != nil {
			return err
		}
		if result.CanAdjust, err = hasPermission(ctx, tx, actor, "sales:edit"); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `SELECT CASE WHEN m.sale_id IS NULL THEN 'manual' WHEN m.refund_id IS NOT NULL THEN 'return' WHEN m.receivable_payment_id IS NOT NULL THEN 'receivable' WHEN m.exchange_id IS NOT NULL THEN 'exchange' ELSE 'sale' END,
			m.amount::text,m.sale_id::text,s.sale_number::text,m.reason,u.name,m.created_at
			FROM customer_credit_movements m LEFT JOIN sales s ON (s.tenant_id,s.id)=(m.tenant_id,m.sale_id)
			JOIN users u ON (u.tenant_id,u.id)=(m.tenant_id,m.created_by)
			WHERE m.tenant_id=$1 AND m.customer_id=$2 ORDER BY m.created_at DESC,m.id DESC LIMIT $3 OFFSET $4`,
			actor.TenantID, customerID, limit+1, offset)
		if err != nil {
			return err
		}
		result.Items, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (CustomerCreditMovement, error) {
			item, err := pgx.RowToStructByPos[CustomerCreditMovement](row)
			item.CreatedAt = item.CreatedAt.UTC()
			return item, err
		})
		if len(result.Items) > limit {
			result.Items, result.HasMore = result.Items[:limit], true
		}
		return err
	})
	return result, err
}

// AdjustCustomerCredit gives or takes credit by hand. Only the owner can: it is worth money. A retry with the same
// key does not repeat it.
func (s Service) AdjustCustomerCredit(ctx context.Context, actor auth.Identity, customerID, key string, input CustomerCreditInput) (CustomerCredit, error) {
	input.Reason = strings.TrimSpace(input.Reason)
	amount, valid := money.Parse(input.Amount)
	if !validID(input.StoreID) || !validID(customerID) || !keyPattern.MatchString(key) {
		return CustomerCredit{}, ErrInvalid
	}
	if !valid || amount == 0 || input.Reason == "" || !utf8.ValidString(input.Reason) || utf8.RuneCountInString(input.Reason) > 200 ||
		strings.IndexFunc(input.Reason, unicode.IsControl) >= 0 {
		return CustomerCredit{}, ErrCreditAdjustment
	}
	signed := money.Format(amount)
	if input.Remove {
		signed = "-" + signed
	}
	err := s.cash.WriteStoreSales(ctx, actor, input.StoreID, func(tx pgx.Tx, _ bool) error {
		allowed, err := hasPermission(ctx, tx, actor, "sales:edit")
		if err != nil {
			return err
		}
		if !allowed {
			return auth.ErrForbidden
		}
		// The customer's lock also serializes two attempts with the same key.
		balance, err := lockCredit(ctx, tx, actor.TenantID, input.StoreID, customerID)
		if err != nil {
			return err
		}
		var same bool
		err = tx.QueryRow(ctx, `SELECT customer_id=$3::uuid AND amount=$4::text::numeric AND reason=$5 AND created_by=$6
			FROM customer_credit_movements WHERE tenant_id=$1 AND idempotency_key=$2`,
			actor.TenantID, key, customerID, signed, input.Reason, actor.UserID).Scan(&same)
		if err == nil {
			if !same {
				return cash.ErrIdempotency
			}
			return nil
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if input.Remove && amount > balance {
			return ErrCreditInsufficient
		}
		_, err = tx.Exec(ctx, `INSERT INTO customer_credit_movements(tenant_id,store_id,customer_id,amount,reason,idempotency_key,created_by)
			VALUES ($1,$2,$3,$4::text::numeric,$5,$6,$7)`, actor.TenantID, input.StoreID, customerID, signed, input.Reason, key, actor.UserID)
		return err
	})
	if err != nil {
		return CustomerCredit{}, err
	}
	return s.CustomerCredit(ctx, actor, input.StoreID, customerID, 20, 0)
}

// lockCredit makes the changes of one customer's credit wait for each other and reads the balance.
func lockCredit(ctx context.Context, tx pgx.Tx, tenantID, storeID, customerID string) (int64, error) {
	var locked, text string
	err := tx.QueryRow(ctx, `SELECT id::text FROM customers WHERE tenant_id=$1 AND store_id=$2 AND id=$3 FOR NO KEY UPDATE`,
		tenantID, storeID, customerID).Scan(&locked)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, ErrCustomerNotFound
	}
	if err != nil {
		return 0, err
	}
	if err := tx.QueryRow(ctx, creditBalance, tenantID, customerID).Scan(&text); err != nil {
		return 0, err
	}
	balance, valid := money.Parse(text)
	if !valid {
		return 0, errors.New("saldo a favor inválido en la base")
	}
	return balance, nil
}

// customerOrBuyer resolves the customer chosen, or else the one of the original sale.
func customerOrBuyer(ctx context.Context, tx pgx.Tx, tenantID, storeID, saleID, customerID string, missing error) (id, name string, err error) {
	err = tx.QueryRow(ctx, `SELECT c.id::text,c.name FROM customers c
		WHERE c.tenant_id=$1 AND c.store_id=$2 AND c.id=coalesce(NULLIF($3,'')::uuid,
			(SELECT s.customer_id FROM sales s WHERE s.tenant_id=$1 AND s.store_id=$2 AND s.id=$4))`,
		tenantID, storeID, customerID, saleID).Scan(&id, &name)
	if errors.Is(err, pgx.ErrNoRows) {
		if customerID != "" {
			return "", "", ErrCustomerNotFound
		}
		return "", "", missing
	}
	return id, name, err
}

// leaveCredit adds what a refund leaves in favour of the customer.
func leaveCredit(ctx context.Context, tx pgx.Tx, actor auth.Identity, storeID, customerID, saleID, refundID, amount string) error {
	_, err := tx.Exec(ctx, `INSERT INTO customer_credit_movements(tenant_id,store_id,customer_id,amount,sale_id,refund_id,created_by)
		VALUES ($1,$2,$3,$4::text::numeric,$5,$6,$7)`, actor.TenantID, storeID, customerID, amount, saleID, refundID, actor.UserID)
	return err
}

// spendCredit pays a sale, or the fiado payment or exchange difference given, with the customer's balance. The lock keeps two simultaneous
// uses from spending it twice.
func spendCredit(ctx context.Context, tx pgx.Tx, actor auth.Identity, storeID, customerID, saleID string, receivablePaymentID, exchangeID *string, amount int64) error {
	balance, err := lockCredit(ctx, tx, actor.TenantID, storeID, customerID)
	if err != nil {
		return err
	}
	if amount <= 0 || amount > balance {
		return ErrCreditInsufficient
	}
	_, err = tx.Exec(ctx, `INSERT INTO customer_credit_movements(tenant_id,store_id,customer_id,amount,sale_id,receivable_payment_id,exchange_id,created_by)
		VALUES ($1,$2,$3,-($4::text::numeric),$5,$6,$7,$8)`, actor.TenantID, storeID, customerID, money.Format(amount), saleID, receivablePaymentID, exchangeID, actor.UserID)
	return err
}

// removeSaleCredit undoes the movements of a voided sale: what it used goes back to the customer, and what a
// return of it left is taken away unless it was already spent.
func removeSaleCredit(ctx context.Context, tx pgx.Tx, tenantID, saleID string) error {
	var customers []string
	if err := tx.QueryRow(ctx, `SELECT coalesce(array_agg(id::text),'{}') FROM (SELECT id FROM customers WHERE tenant_id=$1 AND id IN
		(SELECT customer_id FROM customer_credit_movements WHERE tenant_id=$1 AND sale_id=$2) ORDER BY id FOR NO KEY UPDATE) locked`,
		tenantID, saleID).Scan(&customers); err != nil || len(customers) == 0 {
		return err
	}
	if _, err := tx.Exec(ctx, `DELETE FROM customer_credit_movements WHERE tenant_id=$1 AND sale_id=$2`, tenantID, saleID); err != nil {
		return err
	}
	for _, customer := range customers {
		var spent bool
		if err := tx.QueryRow(ctx, `SELECT COALESCE(sum(amount),0)<0 FROM customer_credit_movements WHERE tenant_id=$1 AND customer_id=$2`,
			tenantID, customer).Scan(&spent); err != nil {
			return err
		}
		if spent {
			return ErrVoidCredit
		}
	}
	return nil
}
