package purchases

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"time"

	"retail-platform/api/internal/modules/auth"
	"retail-platform/api/internal/platform/money"

	"github.com/jackc/pgx/v5"
)

var ErrPaymentPart = errors.New("este pago es parte de un pago al proveedor: anulalo desde Proveedores")
var ErrAccountChanged = errors.New("el saldo de alguna compra cambió: revisá el reparto y volvé a registrar el pago")
var ErrLeftover = errors.New("el pago supera lo que debés en las compras elegidas: confirmá que el resto quede a favor")
var ErrSettlement = errors.New("el descuento y el saldo a favor no pueden superar lo que debés en las compras elegidas")
var ErrCreditExceeds = errors.New("no tenés tanto saldo a favor con este proveedor")
var ErrCreditUsed = errors.New("el saldo a favor que dejó este pago ya se usó: anulá primero el pago que lo usó")

const (
	maxPaymentOrders  = 500
	maxPaymentTenders = 24
	// Keeps every sum of tenders far from overflowing int64 cents.
	maxPaymentCents = int64(1_000_000_000_000_000)
)

// SupplierBalance is what the commerce owes one supplier across the branches
// the person can see, and the credit it has with them.
type SupplierBalance struct {
	SupplierID        string `json:"supplierId"`
	Balance           string `json:"balance"`
	OrdersWithBalance int64  `json:"ordersWithBalance"`
	Credit            string `json:"credit"`
	Currency          string `json:"currency"`
}

// AccountOrder is an order that still owes money, or whose total is unknown
// because a line has no cost (Balance nil): that one cannot join a payment.
type AccountOrder struct {
	ID        string    `json:"id"`
	Number    int32     `json:"number"`
	StoreID   string    `json:"storeId"`
	StoreName string    `json:"storeName"`
	Reference string    `json:"reference"`
	Status    string    `json:"status"`
	OrderedAt time.Time `json:"orderedAt"`
	Payable   *string   `json:"payable"`
	Paid      string    `json:"paid"`
	Discount  string    `json:"discount"`
	Balance   *string   `json:"balance"`
}

type Tender struct {
	ID         string     `json:"id"`
	Method     string     `json:"method"`
	Amount     string     `json:"amount"`
	CheckDueOn *string    `json:"checkDueOn"`
	Reference  string     `json:"reference"`
	VoidedAt   *time.Time `json:"voidedAt"`
	VoidReason string     `json:"voidReason"`
}

type PaymentCoverage struct {
	OrderID   string `json:"orderId"`
	Number    int32  `json:"number"`
	StoreName string `json:"storeName"`
	Amount    string `json:"amount"`
	Discount  string `json:"discount"`
}

// AccountPayment is one entry of the supplier's history: a payment to the
// supplier, or (kind "order") one registered directly on a single order.
type AccountPayment struct {
	ID             string            `json:"id"`
	Kind           string            `json:"kind"`
	StoreID        string            `json:"storeId"`
	PaidOn         string            `json:"paidOn"`
	Discount       string            `json:"discount"`
	DiscountReason string            `json:"discountReason"`
	CreditUsed     string            `json:"creditUsed"`
	Note           string            `json:"note"`
	CreatedAt      time.Time         `json:"createdAt"`
	VoidedAt       *time.Time        `json:"voidedAt"`
	VoidReason     string            `json:"voidReason"`
	CanVoid        bool              `json:"canVoid"`
	Tenders        []Tender          `json:"tenders"`
	Orders         []PaymentCoverage `json:"orders"`
}

type SupplierAccount struct {
	SupplierID   string           `json:"supplierId"`
	SupplierName string           `json:"supplierName"`
	Currency     string           `json:"currency"`
	Timezone     string           `json:"timezone"`
	CanManage    bool             `json:"canManage"`
	Credit       string           `json:"credit"`
	Orders       []AccountOrder   `json:"orders"`
	Payments     []AccountPayment `json:"payments"`
	// MorePayments tells that only the latest payments are listed.
	MorePayments bool `json:"morePayments"`
}

type TenderInput struct {
	Method     string `json:"method"`
	Amount     string `json:"amount"`
	CheckDueOn string `json:"checkDueOn,omitempty"`
	Reference  string `json:"reference,omitempty"`
}

type AccountOrderInput struct {
	OrderID string `json:"orderId"`
	// Balance the person saw. If it changed, the payment is rejected instead
	// of being spread differently from the preview.
	Balance string `json:"balance"`
}

type AccountPaymentInput struct {
	StoreID        string              `json:"storeId"`
	PaidOn         string              `json:"paidOn"`
	Orders         []AccountOrderInput `json:"orders"`
	Tenders        []TenderInput       `json:"tenders"`
	Discount       string              `json:"discount,omitempty"`
	DiscountReason string              `json:"discountReason,omitempty"`
	CreditUsed     string              `json:"creditUsed,omitempty"`
	// KeepCredit confirms that what exceeds the chosen orders stays as credit.
	KeepCredit bool   `json:"keepCredit,omitempty"`
	Note       string `json:"note,omitempty"`
}

type VoidAccountPaymentInput struct {
	StoreID string `json:"storeId"`
	// TenderID voids a single check or transfer; empty voids the whole payment.
	TenderID string `json:"tenderId,omitempty"`
	Reason   string `json:"reason"`
}

// visibleStores: $1 tenant, $2 user.
const visibleStores = `(SELECT us.store_id FROM user_stores us JOIN stores vs ON (vs.tenant_id,vs.id)=(us.tenant_id,us.store_id)
	WHERE us.tenant_id=$1 AND us.user_id=$2 AND vs.status='active')`

// supplierCredit is the money handed to the supplier s that covers no order:
// what exceeded the orders of each payment, less the credit already used, plus
// what was paid on orders that ended up costing less (a cancelled one). A
// discount never turns into credit.
const supplierCredit = `((SELECT coalesce(sum(t.amount),0) FROM supplier_payments sp
		JOIN supplier_payment_tenders t ON (t.tenant_id,t.supplier_payment_id)=(sp.tenant_id,sp.id)
		WHERE (sp.tenant_id,sp.supplier_id)=(s.tenant_id,s.id) AND t.voided_at IS NULL)
	-(SELECT coalesce(sum(p.amount),0) FROM supplier_payments sp
		JOIN purchase_order_payments p ON (p.tenant_id,p.supplier_payment_id)=(sp.tenant_id,sp.id)
		WHERE (sp.tenant_id,sp.supplier_id)=(s.tenant_id,s.id) AND p.voided_at IS NULL AND p.method<>'discount')
	+(SELECT coalesce(sum(greatest(0,least(money.paid,money.paid+money.discounted-money.payable))),0)
		FROM purchase_orders o` + orderMoney + `
		WHERE (o.tenant_id,o.supplier_id)=(s.tenant_id,s.id) AND money.payable IS NOT NULL))::numeric(18,2)`

func creditCents(ctx context.Context, tx pgx.Tx, tenantID, supplierID string) (int64, error) {
	var cents int64
	err := tx.QueryRow(ctx, `SELECT (`+supplierCredit+`*100)::bigint FROM suppliers s WHERE s.tenant_id=$1 AND s.id=$2`, tenantID, supplierID).Scan(&cents)
	return cents, err
}

// checkCredit rejects a void that would leave credit used that no longer exists.
func checkCredit(ctx context.Context, tx pgx.Tx, tenantID, supplierID string) error {
	cents, err := creditCents(ctx, tx, tenantID, supplierID)
	if err == nil && cents < 0 {
		return ErrCreditUsed
	}
	return err
}

// SupplierBalances lists the suppliers with debt or credit.
func (s Service) SupplierBalances(ctx context.Context, actor auth.Identity, storeID string) ([]SupplierBalance, error) {
	if !validID(storeID) {
		return nil, ErrInvalid
	}
	var result []SupplierBalance
	err := s.withStore(ctx, actor, storeID, false, func(tx pgx.Tx, access orderAccess) error {
		rows, err := tx.Query(ctx, `SELECT s.id::text,debt.balance::text,debt.orders,credit.amount::text,$3::text FROM suppliers s
			CROSS JOIN LATERAL (
				SELECT coalesce(sum(money.payable-money.paid-money.discounted),0)::numeric(18,2) AS balance,count(*) AS orders
				FROM purchase_orders o`+orderMoney+`
				WHERE (o.tenant_id,o.supplier_id)=(s.tenant_id,s.id) AND o.store_id IN `+visibleStores+`
				AND money.payable>money.paid+money.discounted
			) debt CROSS JOIN LATERAL (SELECT `+supplierCredit+` AS amount) credit
			WHERE s.tenant_id=$1 AND (debt.orders>0 OR credit.amount>0) ORDER BY s.id`, actor.TenantID, actor.UserID, access.currency)
		if err != nil {
			return err
		}
		result, err = pgx.CollectRows(rows, pgx.RowToStructByPos[SupplierBalance])
		return err
	})
	return result, err
}

func (s Service) SupplierAccount(ctx context.Context, actor auth.Identity, storeID, supplierID string) (SupplierAccount, error) {
	if !validID(storeID) || !validID(supplierID) {
		return SupplierAccount{}, ErrInvalid
	}
	var result SupplierAccount
	err := s.withStore(ctx, actor, storeID, false, func(tx pgx.Tx, access orderAccess) error {
		var err error
		result, err = readAccount(ctx, tx, actor, access, supplierID)
		return err
	})
	return result, err
}

// accountOrders reads, oldest first, the orders of a supplier in the branches
// the person can see. $1 tenant, $2 user, $3 supplier.
func accountOrders(ctx context.Context, tx pgx.Tx, actor auth.Identity, supplierID string) ([]AccountOrder, error) {
	rows, err := tx.Query(ctx, `SELECT o.id::text,o.number,o.store_id::text,st.name,o.reference,o.status,o.ordered_at,
			money.payable::text,money.paid::text,money.discounted::text,(money.payable-money.paid-money.discounted)::numeric(18,2)::text
		FROM purchase_orders o JOIN stores st ON (st.tenant_id,st.id)=(o.tenant_id,o.store_id)`+orderMoney+`
		WHERE o.tenant_id=$1 AND o.supplier_id=$3 AND o.store_id IN `+visibleStores+`
		AND (money.payable IS NULL OR money.payable>money.paid+money.discounted)
		ORDER BY o.ordered_at,o.id`, actor.TenantID, actor.UserID, supplierID)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, func(row pgx.CollectableRow) (AccountOrder, error) {
		order, err := pgx.RowToStructByPos[AccountOrder](row)
		order.OrderedAt = order.OrderedAt.UTC()
		return order, err
	})
}

const accountPaymentsLimit = 50

func readAccount(ctx context.Context, tx pgx.Tx, actor auth.Identity, access orderAccess, supplierID string) (SupplierAccount, error) {
	result := SupplierAccount{Currency: access.currency, Timezone: access.timezone, CanManage: access.manage}
	err := tx.QueryRow(ctx, `SELECT s.id::text,s.name,`+supplierCredit+`::text FROM suppliers s WHERE s.tenant_id=$1 AND s.id=$2`,
		actor.TenantID, supplierID).Scan(&result.SupplierID, &result.SupplierName, &result.Credit)
	if errors.Is(err, pgx.ErrNoRows) {
		return result, ErrNotFound
	}
	if err != nil {
		return result, err
	}
	if result.Orders, err = accountOrders(ctx, tx, actor, supplierID); err != nil {
		return result, err
	}
	// A payment that also covers branches the person cannot see is listed with
	// the orders they can, and only someone with access to all may void it.
	rows, err := tx.Query(ctx, `SELECT * FROM (
		SELECT sp.id::text,'supplier',sp.store_id::text,sp.paid_on::text,sp.discount::text,sp.discount_reason,sp.credit_used::text,sp.note,
			sp.created_at,sp.voided_at,sp.void_reason,
			$4 AND sp.voided_at IS NULL AND NOT coverage.hidden AND (coverage.orders IS NOT NULL OR sp.store_id IN `+visibleStores+`),
			(SELECT coalesce(jsonb_agg(jsonb_build_object('id',t.id,'method',t.method,'amount',t.amount::text,'checkDueOn',t.check_due_on::text,
				'reference',t.reference,'voidedAt',t.voided_at,'voidReason',t.void_reason) ORDER BY t.position),'[]'::jsonb)
			 FROM supplier_payment_tenders t WHERE (t.tenant_id,t.supplier_payment_id)=(sp.tenant_id,sp.id)),
			coalesce(coverage.orders,'[]'::jsonb)
		FROM supplier_payments sp CROSS JOIN LATERAL (
			SELECT coalesce(bool_or(NOT part.visible),false) AS hidden,
				jsonb_agg(jsonb_build_object('orderId',part.id,'number',part.number,'storeName',part.store,'amount',part.amount::text,
					'discount',part.discount::text) ORDER BY part.ordered_at,part.id) FILTER (WHERE part.visible) AS orders
			FROM (
				SELECT o.id,o.number,o.ordered_at,st.name AS store,o.store_id IN `+visibleStores+` AS visible,
					coalesce(sum(p.amount) FILTER (WHERE p.method<>'discount'),0)::numeric(18,2) AS amount,
					coalesce(sum(p.amount) FILTER (WHERE p.method='discount'),0)::numeric(18,2) AS discount
				FROM purchase_order_payments p JOIN purchase_orders o ON (o.tenant_id,o.id)=(p.tenant_id,p.purchase_order_id)
				JOIN stores st ON (st.tenant_id,st.id)=(o.tenant_id,o.store_id)
				WHERE (p.tenant_id,p.supplier_payment_id)=(sp.tenant_id,sp.id) AND (p.voided_at IS NULL OR sp.voided_at IS NOT NULL)
				GROUP BY o.id,o.number,o.ordered_at,o.store_id,st.name
			) part
		) coverage
		WHERE sp.tenant_id=$1 AND sp.supplier_id=$3 AND (coverage.orders IS NOT NULL OR sp.store_id IN `+visibleStores+`)
		UNION ALL
		SELECT p.id::text,'order',p.store_id::text,p.paid_on::text,'0.00','','0.00',p.note,p.created_at,p.voided_at,p.void_reason,
			$4 AND p.voided_at IS NULL,
			jsonb_build_array(jsonb_build_object('id',p.id,'method',p.method,'amount',p.amount::text,'checkDueOn',p.check_due_on::text,
				'reference',p.reference,'voidedAt',p.voided_at,'voidReason',p.void_reason)),
			jsonb_build_array(jsonb_build_object('orderId',o.id,'number',o.number,'storeName',st.name,'amount',p.amount::text,'discount','0.00'))
		FROM purchase_order_payments p JOIN purchase_orders o ON (o.tenant_id,o.id)=(p.tenant_id,p.purchase_order_id)
		JOIN stores st ON (st.tenant_id,st.id)=(o.tenant_id,o.store_id)
		WHERE p.tenant_id=$1 AND o.supplier_id=$3 AND p.supplier_payment_id IS NULL AND o.store_id IN `+visibleStores+`
	) entries ORDER BY 9 DESC,1 LIMIT $5`, actor.TenantID, actor.UserID, supplierID, access.manage, accountPaymentsLimit+1)
	if err != nil {
		return result, err
	}
	result.Payments, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (AccountPayment, error) {
		payment, err := pgx.RowToStructByPos[AccountPayment](row)
		payment.CreatedAt = payment.CreatedAt.UTC()
		return payment, err
	})
	if len(result.Payments) > accountPaymentsLimit {
		result.Payments, result.MorePayments = result.Payments[:accountPaymentsLimit], true
	}
	return result, err
}

func optionalCents(value *string) (int64, bool) {
	if *value == "" {
		*value = "0.00"
		return 0, true
	}
	cents, valid := money.Parse(*value)
	*value = money.Format(cents)
	return cents, valid && cents >= 0 && cents <= maxPaymentCents
}

func (input *AccountPaymentInput) normalize() (tenders []int64, discount, credit int64, valid bool) {
	input.Note = strings.TrimSpace(input.Note)
	input.DiscountReason = strings.TrimSpace(input.DiscountReason)
	discount, discountValid := optionalCents(&input.Discount)
	credit, creditValid := optionalCents(&input.CreditUsed)
	if !validID(input.StoreID) || !validDate(input.PaidOn) || !discountValid || !creditValid ||
		!validText(input.Note, 300) || !validText(input.DiscountReason, 120) || (discount == 0 && input.DiscountReason != "") ||
		len(input.Orders) > maxPaymentOrders || len(input.Tenders) > maxPaymentTenders ||
		(len(input.Tenders) == 0 && discount == 0 && credit == 0) {
		return nil, 0, 0, false
	}
	input.Tenders = append([]TenderInput(nil), input.Tenders...)
	for i := range input.Tenders {
		tender := &input.Tenders[i]
		tender.Reference = strings.TrimSpace(tender.Reference)
		cents, ok := money.Parse(tender.Amount)
		switch tender.Method {
		case "cash", "transfer", "check", "card", "other":
		default:
			ok = false
		}
		if !ok || cents <= 0 || cents > maxPaymentCents || !validText(tender.Reference, 80) ||
			(tender.CheckDueOn != "" && (tender.Method != "check" || !validDate(tender.CheckDueOn) || tender.CheckDueOn < input.PaidOn)) {
			return nil, 0, 0, false
		}
		tender.Amount = money.Format(cents)
		tenders = append(tenders, cents)
	}
	seen := make(map[string]bool, len(input.Orders))
	for _, order := range input.Orders {
		if _, ok := money.Parse(order.Balance); !ok || !validID(order.OrderID) || seen[order.OrderID] {
			return nil, 0, 0, false
		}
		seen[order.OrderID] = true
	}
	return tenders, discount, credit, true
}

// allocation is the part of source (an index into the sources of the payment)
// that covers debt (an index into the orders, oldest first).
type allocation struct {
	source, debt int
	cents        int64
}

// allocate spends each source in turn on the oldest debt still open and
// returns what is left of the sources once every debt is covered.
func allocate(debts, sources []int64) (parts []allocation, leftover int64) {
	open, debt := int64(0), -1
	for source, cents := range sources {
		for cents > 0 {
			for open == 0 && debt < len(debts)-1 {
				debt++
				open = debts[debt]
			}
			if open == 0 {
				leftover += cents
				break
			}
			part := min(cents, open)
			parts = append(parts, allocation{source, debt, part})
			cents -= part
			open -= part
		}
	}
	return parts, leftover
}

// PaySupplier records one payment to a supplier and spreads it over the chosen
// orders, oldest first: the discount, then the credit used, then each tender in
// the order given.
func (s Service) PaySupplier(ctx context.Context, actor auth.Identity, supplierID, key string, input AccountPaymentInput) (SupplierAccount, error) {
	tenders, discount, credit, valid := input.normalize()
	if !valid || !validID(supplierID) || !keyPattern.MatchString(key) {
		return SupplierAccount{}, ErrInvalid
	}
	body, err := json.Marshal(struct {
		SupplierID string
		AccountPaymentInput
	}{supplierID, input})
	if err != nil {
		return SupplierAccount{}, err
	}
	digest := sha256.Sum256(body)
	var result SupplierAccount
	err = s.withStore(ctx, actor, input.StoreID, true, func(tx pgx.Tx, access orderAccess) error {
		var creator string
		var priorHash []byte
		err := tx.QueryRow(ctx, `SELECT created_by,request_hash FROM supplier_payments WHERE tenant_id=$1 AND idempotency_key=$2`,
			actor.TenantID, key).Scan(&creator, &priorHash)
		if err == nil {
			if creator != actor.UserID || !bytes.Equal(priorHash, digest[:]) {
				return ErrKey
			}
			result, err = readAccount(ctx, tx, actor, access, supplierID)
			return err
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		var future bool
		if err := tx.QueryRow(ctx, `SELECT $1::date > (clock_timestamp() AT TIME ZONE $2)::date`, input.PaidOn, access.timezone).Scan(&future); err != nil {
			return err
		}
		if future {
			return ErrInvalid
		}
		// The tenant lock taken by withStore serializes payments, so neither the
		// credit nor the balances read here can change before the inserts.
		available, err := creditCents(ctx, tx, actor.TenantID, supplierID)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		if credit > available {
			return ErrCreditExceeds
		}
		owed, err := accountOrders(ctx, tx, actor, supplierID)
		if err != nil {
			return err
		}
		expected := make(map[string]int64, len(input.Orders))
		for _, order := range input.Orders {
			expected[order.OrderID], _ = money.Parse(order.Balance)
		}
		var orders []AccountOrder
		var debts []int64
		var debt int64
		for _, order := range owed {
			seen, chosen := expected[order.ID]
			if !chosen {
				continue
			}
			if order.Balance == nil {
				return ErrAccountChanged
			}
			cents, _ := money.Parse(*order.Balance)
			if cents != seen {
				return ErrAccountChanged
			}
			orders, debts, debt = append(orders, order), append(debts, cents), debt+cents
		}
		if len(orders) != len(input.Orders) {
			return ErrAccountChanged
		}
		if discount+credit > debt {
			return ErrSettlement
		}
		parts, leftover := allocate(debts, append([]int64{discount, credit}, tenders...))
		if leftover > 0 && !input.KeepCredit {
			return ErrLeftover
		}

		var paymentID string
		if err := tx.QueryRow(ctx, `INSERT INTO supplier_payments(tenant_id,store_id,supplier_id,paid_on,discount,discount_reason,credit_used,note,
			created_by,idempotency_key,request_hash)
			VALUES ($1,$2,$3,$4::date,$5::text::numeric,$6,$7::text::numeric,$8,$9,$10,$11) RETURNING id::text`,
			actor.TenantID, input.StoreID, supplierID, input.PaidOn, input.Discount, input.DiscountReason, input.CreditUsed, input.Note,
			actor.UserID, key, digest[:]).Scan(&paymentID); err != nil {
			return err
		}
		tenderIDs := make([]string, len(input.Tenders))
		for i, tender := range input.Tenders {
			if err := tx.QueryRow(ctx, `INSERT INTO supplier_payment_tenders(tenant_id,supplier_payment_id,position,method,amount,check_due_on,reference)
				VALUES ($1,$2,$3,$4,$5::text::numeric,NULLIF($6,'')::date,$7) RETURNING id::text`,
				actor.TenantID, paymentID, i+1, tender.Method, tender.Amount, tender.CheckDueOn, tender.Reference).Scan(&tenderIDs[i]); err != nil {
				return err
			}
		}
		for i, part := range parts {
			source, tenderID := TenderInput{Method: "discount", Reference: input.DiscountReason}, ""
			switch {
			case part.source == 1:
				source = TenderInput{Method: "credit"}
			case part.source > 1:
				source, tenderID = input.Tenders[part.source-2], tenderIDs[part.source-2]
			}
			order := orders[part.debt]
			// References are capped at 80 on orders; the full reason stays on the payment.
			reference := []rune(source.Reference)
			if len(reference) > 80 {
				reference = reference[:80]
			}
			if _, err := tx.Exec(ctx, `INSERT INTO purchase_order_payments(tenant_id,store_id,purchase_order_id,method,amount,paid_on,check_due_on,
				reference,note,created_by,idempotency_key,request_hash,supplier_payment_id,supplier_payment_tender_id)
				VALUES ($1,$2,$3,$4,$5::text::numeric,$6::date,NULLIF($7,'')::date,$8,$9,$10,$11,$12,$13,NULLIF($14,'')::uuid)`,
				actor.TenantID, order.StoreID, order.ID, source.Method, money.Format(part.cents), input.PaidOn, source.CheckDueOn,
				string(reference), input.Note, actor.UserID, fmt.Sprintf("%s.%d", paymentID, i+1), digest[:], paymentID, tenderID); err != nil {
				return err
			}
		}
		result, err = readAccount(ctx, tx, actor, access, supplierID)
		return err
	})
	return result, err
}

// VoidSupplierPayment cancels a whole payment, or only one of its tenders (a
// bounced check): the orders it covered owe that amount again. Voiding twice
// returns the account unchanged.
func (s Service) VoidSupplierPayment(ctx context.Context, actor auth.Identity, supplierID, paymentID string, input VoidAccountPaymentInput) (SupplierAccount, error) {
	input.Reason = strings.TrimSpace(input.Reason)
	if !validID(supplierID) || !validID(paymentID) || !validID(input.StoreID) || (input.TenderID != "" && !validID(input.TenderID)) ||
		input.Reason == "" || !validText(input.Reason, 300) {
		return SupplierAccount{}, ErrInvalid
	}
	var result SupplierAccount
	err := s.withStore(ctx, actor, input.StoreID, true, func(tx pgx.Tx, access orderAccess) error {
		var visible bool
		err := tx.QueryRow(ctx, `SELECT CASE WHEN count(p.id)=0 THEN sp.store_id IN `+visibleStores+`
				ELSE bool_and(p.store_id IN `+visibleStores+`) END
			FROM supplier_payments sp LEFT JOIN purchase_order_payments p ON (p.tenant_id,p.supplier_payment_id)=(sp.tenant_id,sp.id)
			WHERE sp.tenant_id=$1 AND sp.supplier_id=$3 AND sp.id=$4 GROUP BY sp.id,sp.store_id`,
			actor.TenantID, actor.UserID, supplierID, paymentID).Scan(&visible)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		if !visible {
			return auth.ErrForbidden
		}
		whole := input.TenderID == ""
		if !whole {
			var exists, others bool
			if err := tx.QueryRow(ctx, `SELECT coalesce(bool_or(id=$3),false),coalesce(bool_or(id<>$3 AND voided_at IS NULL),false)
				FROM supplier_payment_tenders WHERE tenant_id=$1 AND supplier_payment_id=$2`, actor.TenantID, paymentID, input.TenderID).Scan(&exists, &others); err != nil {
				return err
			}
			if !exists {
				return ErrNotFound
			}
			// Without its last tender the payment is void, discount included.
			whole = !others
		}
		if whole {
			input.TenderID = ""
			if _, err := tx.Exec(ctx, `UPDATE supplier_payments SET voided_at=clock_timestamp(),voided_by=$3,void_reason=$4
				WHERE tenant_id=$1 AND id=$2 AND voided_at IS NULL`, actor.TenantID, paymentID, actor.UserID, input.Reason); err != nil {
				return err
			}
		}
		if _, err := tx.Exec(ctx, `UPDATE supplier_payment_tenders SET voided_at=clock_timestamp(),voided_by=$3,void_reason=$4
			WHERE tenant_id=$1 AND supplier_payment_id=$2 AND voided_at IS NULL AND ($5='' OR id=NULLIF($5,'')::uuid)`,
			actor.TenantID, paymentID, actor.UserID, input.Reason, input.TenderID); err != nil {
			return err
		}
		if _, err := tx.Exec(ctx, `UPDATE purchase_order_payments SET voided_at=clock_timestamp(),voided_by=$3,void_reason=$4
			WHERE tenant_id=$1 AND supplier_payment_id=$2 AND voided_at IS NULL AND ($5='' OR supplier_payment_tender_id=NULLIF($5,'')::uuid)`,
			actor.TenantID, paymentID, actor.UserID, input.Reason, input.TenderID); err != nil {
			return err
		}
		if err := checkCredit(ctx, tx, actor.TenantID, supplierID); err != nil {
			return err
		}
		result, err = readAccount(ctx, tx, actor, access, supplierID)
		return err
	})
	return result, err
}
