package sales

import (
	"bytes"
	"cmp"
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"math/big"
	"slices"
	"time"

	"retail-platform/api/internal/modules/auth"
	"retail-platform/api/internal/modules/cash"
	"retail-platform/api/internal/modules/inventory"
	"retail-platform/api/internal/platform/money"

	"github.com/jackc/pgx/v5"
)

var ErrExchangeInvalid = errors.New("verificá la ubicación, las variantes y las cantidades del cambio")
var ErrExchangeUnavailable = errors.New("esta devolución ya tiene una resolución registrada")
var ErrExchangeStock = errors.New("stock disponible insuficiente para entregar las prendas del cambio")
var ErrExchangeDifference = errors.New("el cobro o reintegro debe corresponder a la diferencia del cambio")
var ErrExchangeChargeAmount = errors.New("el importe cobrado debe coincidir con la diferencia del cambio")
var ErrExchangeKey = errors.New("la clave de idempotencia ya se usó para otro cambio")
var ErrExchangeDirect = errors.New("no se puede repartir el cambio directo en precios exactos: usá un descuento o recargo por prenda")

// Limits of the adjustment on a replacement: DiscountPercent is a discount when
// positive and a surcharge when negative.
const (
	maxExchangeDiscount  = 80
	maxExchangeSurcharge = 100
)

type ReturnExchangeInput struct {
	DebtCreditAmount *string `json:"debtCreditAmount,omitempty"`
	// Direct prices the replacements at exactly the value of what comes back: no charge and no refund.
	Direct     bool                 `json:"direct,omitempty"`
	StoreID    string               `json:"storeId"`
	LocationID string               `json:"locationId"`
	Items      []ItemInput          `json:"items"`
	Charge     *ExchangeChargeInput `json:"charge,omitempty"`
	Refund     *ExchangeRefundInput `json:"refund,omitempty"`
}

type ExchangeChargeInput struct {
	SessionID string `json:"cashSessionId"`
	// OnCredit leaves what the payments do not cover as a fiado of the customer (CustomerID, or the
	// customer of the original sale). Payments are then an optional down payment.
	OnCredit   bool   `json:"onCredit,omitempty"`
	CustomerID string `json:"customerId,omitempty"`
	PaymentInput
	Payments []PaymentInput `json:"payments,omitempty"`
}

type ExchangeRefundInput struct {
	SessionID string    `json:"cashSessionId"`
	Payments  []Payment `json:"payments"`
	// CustomerID holds the part left as credit, as in ReturnRefundInput.
	CustomerID string `json:"customerId,omitempty"`
}

type ExchangeChargePayment struct {
	PaymentInput
	Change *string `json:"change,omitempty"`
}

type ExchangeCharge struct {
	SessionID    string                  `json:"cashSessionId"`
	Method       *string                 `json:"method"`
	Amount       string                  `json:"amount"`
	CashReceived *string                 `json:"cashReceived,omitempty"`
	Change       *string                 `json:"change,omitempty"`
	Payments     []ExchangeChargePayment `json:"payments"`
}

type ReturnExchange struct {
	ReturnedQuantities map[string]int32 `json:"returnedQuantities,omitempty"`
	ID                 string           `json:"id"`
	ReturnID           string           `json:"returnId"`
	LocationID         string           `json:"locationId"`
	LocationName       string           `json:"locationName"`
	Total              string           `json:"total"`
	CreatedBy          string           `json:"createdBy"`
	CreatedAt          time.Time        `json:"createdAt"`
	Items              []Item           `json:"items"`
	Charge             *ExchangeCharge  `json:"charge,omitempty"`
	Credit             *ExchangeCredit  `json:"credit,omitempty"`
}

// ExchangeCredit is the part of an exchange difference left on credit.
type ExchangeCredit struct {
	ReceivableID string `json:"receivableId"`
	CustomerID   string `json:"customerId"`
	CustomerName string `json:"customerName"`
	Amount       string `json:"amount"`
}

const exchangeItems = `(SELECT jsonb_agg(jsonb_build_object('variantId',i.variant_id,'product',i.product_name,
	'sku',i.sku,'size',i.size,'color',i.color,'quantity',i.quantity,'unitPrice',i.unit_price::text,
	'subtotal',(i.unit_price*i.quantity)::text) ORDER BY i.variant_id)
	FROM sale_return_exchange_items i WHERE (i.tenant_id,i.exchange_id)=(e.tenant_id,e.id))`

const exchangeReturnedQuantities = `(SELECT jsonb_object_agg(returned.variant_id,returned.quantity) FROM (
	SELECT i.variant_id,sum(i.quantity) AS quantity FROM sale_return_items i
	WHERE i.tenant_id=e.tenant_id AND i.source_exchange_id=e.id GROUP BY i.variant_id
) returned)`

const exchangeCharge = `(SELECT jsonb_strip_nulls(jsonb_build_object('cashSessionId',p.cash_session_id,'method',p.method,
	'amount',p.amount::text,'cashReceived',p.cash_received::text,'change',p.change_amount::text,
	'payments',(SELECT coalesce(jsonb_agg(jsonb_build_object('method',part.method,'amount',part.amount::text,
	    'cashReceived',part.cash_received::text,'change',part.change_amount::text) ORDER BY part.method),'[]')
	FROM sale_return_exchange_charge_payments part WHERE (part.tenant_id,part.exchange_id)=(p.tenant_id,p.exchange_id))))
	FROM sale_return_exchange_charges p WHERE (p.tenant_id,p.exchange_id)=(e.tenant_id,e.id))`

const exchangeCredit = `(SELECT jsonb_build_object('receivableId',c.id,'customerId',c.customer_id,'customerName',c.customer_name_snapshot,
	'amount',c.original_amount::text) FROM receivables c WHERE (c.tenant_id,c.exchange_id)=(e.tenant_id,e.id))`

func (s Service) AddReturnExchange(ctx context.Context, actor auth.Identity, saleID, returnID, key string, input ReturnExchangeInput) (ReturnExchange, error) {
	if !validID(input.StoreID) || !validID(input.LocationID) || !validID(saleID) || !validID(returnID) ||
		!keyPattern.MatchString(key) || len(input.Items) == 0 || len(input.Items) > 100 {
		return ReturnExchange{}, ErrExchangeInvalid
	}
	creditAmount, chargePayments, err := normalizeExchangeInput(&input)
	if err != nil {
		return ReturnExchange{}, err
	}
	body, err := json.Marshal(input)
	if err != nil {
		return ReturnExchange{}, err
	}
	digest := sha256.Sum256(body)
	var result ReturnExchange
	operation := func(tx pgx.Tx, session *cash.Session, supervise bool) error {
		var err error
		result, err = postExchange(ctx, tx, actor, session, supervise, saleID, returnID, key, input, digest[:], creditAmount, chargePayments)
		return err
	}
	var sessionID string
	if input.Charge != nil {
		sessionID = input.Charge.SessionID
	}
	if input.Refund != nil {
		sessionID = input.Refund.SessionID
	}
	if sessionID == "" {
		err = s.cash.WriteStoreSales(ctx, actor, input.StoreID, func(tx pgx.Tx, supervise bool) error {
			return operation(tx, nil, supervise)
		})
	} else {
		err = s.cash.Checkout(ctx, actor, input.StoreID, sessionID, func(tx pgx.Tx, session cash.Session, _ string, supervise bool) error {
			return operation(tx, &session, supervise)
		})
	}
	return result, err
}

func postExchangeCharge(ctx context.Context, tx pgx.Tx, actor auth.Identity, session cash.Session, storeID, saleID, exchangeID, customerID string,
	difference int64, payments []appliedPayment) error {
	var method, received, change *string
	// A single payment that covers the whole difference is summarized on the charge; a down payment of a
	// difference left on credit is only kept in the payment rows.
	if len(payments) == 1 {
		if amount, _ := money.Parse(payments[0].Amount); amount == difference {
			method, received, change = &payments[0].Method, payments[0].CashReceived, payments[0].change
		}
	}
	if _, err := tx.Exec(ctx, `INSERT INTO sale_return_exchange_charges
		(tenant_id,exchange_id,cash_session_id,method,amount,cash_received,change_amount)
		VALUES ($1,$2,$3,$4,$5::text::numeric,$6::text::numeric,$7::text::numeric)`,
		actor.TenantID, exchangeID, session.ID, method, money.Format(difference), received, change); err != nil {
		return err
	}
	for _, payment := range payments {
		if _, err := tx.Exec(ctx, `INSERT INTO sale_return_exchange_charge_payments
			(tenant_id,exchange_id,method,amount,cash_received,change_amount)
			VALUES ($1,$2,$3,$4::text::numeric,$5::text::numeric,$6::text::numeric)`,
			actor.TenantID, exchangeID, payment.Method, payment.Amount, payment.CashReceived, payment.change); err != nil {
			return err
		}
		if payment.Method == "cash" {
			amount, _ := money.Parse(payment.Amount)
			if err := cash.PostExchangeCash(ctx, tx, actor, session, saleID, exchangeID, amount); err != nil {
				return err
			}
		}
		if payment.Method == storeCredit {
			holder, _, err := customerOrBuyer(ctx, tx, actor.TenantID, storeID, saleID, customerID, ErrCreditHolder)
			if err != nil {
				return err
			}
			amount, _ := money.Parse(payment.Amount)
			if err := spendCredit(ctx, tx, actor, storeID, holder, saleID, nil, &exchangeID, amount); err != nil {
				return err
			}
		}
	}
	return nil
}

// postExchangeCredit leaves the unpaid part of an exchange difference as a fiado of the customer: the one
// chosen, or else the customer of the original sale.
func postExchangeCredit(ctx context.Context, tx pgx.Tx, actor auth.Identity, storeID, saleID, exchangeID, customerID string, amount int64) error {
	id, name, err := customerOrBuyer(ctx, tx, actor.TenantID, storeID, saleID, customerID, ErrCustomerRequired)
	if err != nil {
		return err
	}
	_, err = tx.Exec(ctx, `INSERT INTO receivables(tenant_id,store_id,sale_id,customer_id,customer_name_snapshot,original_amount,outstanding_amount,exchange_id)
		VALUES ($1,$2,$3,$4,$5,$6::text::numeric,$6::text::numeric,$7)`, actor.TenantID, storeID, saleID, id, name, money.Format(amount), exchangeID)
	return err
}

func readExchange(ctx context.Context, tx pgx.Tx, tenantID, storeID, saleID, id string) (ReturnExchange, error) {
	var result ReturnExchange
	err := tx.QueryRow(ctx, `SELECT e.id,e.return_id,e.location_id,e.location_name,e.total::text,e.created_by,e.created_at,`+exchangeItems+","+exchangeCharge+","+exchangeCredit+`
		FROM sale_return_exchanges e WHERE e.tenant_id=$1 AND e.store_id=$2 AND e.sale_id=$3 AND e.id=$4`,
		tenantID, storeID, saleID, id).Scan(&result.ID, &result.ReturnID, &result.LocationID, &result.LocationName, &result.Total, &result.CreatedBy,
		&result.CreatedAt, &result.Items, &result.Charge, &result.Credit)
	result.CreatedAt = result.CreatedAt.UTC()
	return result, err
}

// postExchange delivers the replacement garments of a recorded return and settles
// the difference (charge, debt credit and refund) inside the caller's transaction.
func postExchange(ctx context.Context, tx pgx.Tx, actor auth.Identity, session *cash.Session, supervise bool, saleID, returnID, key string,
	input ReturnExchangeInput, digest []byte, creditAmount int64, chargePayments []PaymentInput) (ReturnExchange, error) {
	var result ReturnExchange
	err := func() error {
		if _, err := tx.Exec(ctx, "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
			"retail:return-exchange:"+actor.TenantID+":"+key); err != nil {
			return err
		}
		var history ReturnHistory
		if err := readReturnSale(ctx, tx, actor, input.StoreID, saleID, supervise, true, &history); err != nil {
			return err
		}
		var reference string
		var resolved, fromExchange bool
		err := tx.QueryRow(ctx, `SELECT r.reference_amount::text,f.id IS NOT NULL OR e.id IS NOT NULL,r.source_exchange_id IS NOT NULL
			FROM sale_returns r LEFT JOIN sale_return_refunds f
			    ON (f.tenant_id,f.store_id,f.sale_id,f.return_id)=(r.tenant_id,r.store_id,r.sale_id,r.id)
			LEFT JOIN sale_return_exchanges e
			    ON (e.tenant_id,e.store_id,e.sale_id,e.return_id)=(r.tenant_id,r.store_id,r.sale_id,r.id)
			WHERE r.tenant_id=$1 AND r.store_id=$2 AND r.sale_id=$3 AND r.id=$4`,
			actor.TenantID, input.StoreID, saleID, returnID).Scan(&reference, &resolved, &fromExchange)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		var previousID, previousReturn, creator string
		var previousHash []byte
		err = tx.QueryRow(ctx, `SELECT id,return_id,created_by,request_hash FROM sale_return_exchanges
			WHERE tenant_id=$1 AND idempotency_key=$2`, actor.TenantID, key).Scan(&previousID, &previousReturn, &creator, &previousHash)
		if err == nil {
			if previousReturn != returnID || creator != actor.UserID || !bytes.Equal(previousHash, digest[:]) {
				return ErrExchangeKey
			}
			result, err = readExchange(ctx, tx, actor.TenantID, input.StoreID, saleID, previousID)
			return err
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if resolved {
			return ErrExchangeUnavailable
		}
		var balance int64
		if history.OutstandingDebt != nil {
			balance, err = lockReceivableForReturn(ctx, tx, actor.TenantID, input.StoreID, saleID)
			if err != nil {
				return err
			}
			var credited bool
			if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM sale_return_debt_credits
				WHERE tenant_id=$1 AND store_id=$2 AND sale_id=$3 AND return_id=$4)`,
				actor.TenantID, input.StoreID, saleID, returnID).Scan(&credited); err != nil {
				return err
			}
			if credited {
				return ErrExchangeUnavailable
			}
		}
		historical, valid := money.Parse(reference)
		if !valid {
			return ErrExchangeDifference
		}
		lines, total, err := quoteExchange(ctx, tx, actor, input.StoreID, input.Items, input.Direct, historical)
		if err != nil {
			return err
		}
		difference := total - historical
		if (difference > 0) != (input.Charge != nil) {
			return ErrExchangeDifference
		}
		if creditAmount > 0 && (creditAmount > balance || creditAmount > -difference) {
			return ErrDebtCreditAmount
		}
		refundAmount := -difference - creditAmount
		if (refundAmount > 0) != (input.Refund != nil) {
			return ErrExchangeDifference
		}
		if session != nil && session.Status != "OPEN" {
			return cash.ErrSessionState
		}
		var applied []appliedPayment
		var creditBalance int64
		var refundParts []Payment
		var refundSources []exchangeRefundSource
		var cashRefund int64
		if input.Charge != nil {
			applied, creditBalance, err = applyPayments(Input{Payments: chargePayments, OnCredit: input.Charge.OnCredit}, difference)
			if errors.Is(err, ErrPaymentTotal) {
				return ErrExchangeChargeAmount
			}
			if err != nil {
				return err
			}
		}
		if input.Refund != nil {
			var options []Payment
			options, refundSources, err = refundOptionsForReceipt(ctx, tx, actor.TenantID, input.StoreID, saleID, returnID, fromExchange)
			if err != nil {
				return err
			}
			refundParts, cashRefund, err = allocateRefund(ReturnRefundInput{Payments: input.Refund.Payments}, options, money.Format(refundAmount), refundAmount)
			if err != nil {
				return err
			}
		}
		var exchangeID string
		err = tx.QueryRow(ctx, `INSERT INTO sale_return_exchanges(tenant_id,store_id,sale_id,return_id,location_id,location_name,
			total,created_by,idempotency_key,request_hash)
			SELECT l.tenant_id,l.store_id,$3,$4,l.id,l.name,$6::text::numeric,$7,$8,$9 FROM stock_locations l
			WHERE l.tenant_id=$1 AND l.store_id=$2 AND l.id=$5 AND l.status='active' AND l.is_sellable RETURNING id`,
			actor.TenantID, input.StoreID, saleID, returnID, input.LocationID, money.Format(total), actor.UserID, key, digest[:]).Scan(&exchangeID)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrLocation
		}
		if err != nil {
			return err
		}
		for _, line := range lines {
			_, err = tx.Exec(ctx, `INSERT INTO sale_return_exchange_items(tenant_id,exchange_id,variant_id,product_name,sku,size,color,quantity,unit_price)
				VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::text::numeric)`,
				actor.TenantID, exchangeID, line.VariantID, line.Product, line.SKU, line.Size, line.Color, line.Quantity, line.UnitPrice)
			if err != nil {
				return err
			}
			if err := inventory.PostExchangeMovement(ctx, tx, actor, saleID, exchangeID, input.LocationID, line.VariantID, line.SKU, line.Quantity); err != nil {
				if errors.Is(err, inventory.ErrBalance) {
					return ErrExchangeStock
				}
				return err
			}
		}
		if input.Charge != nil {
			if err := postExchangeCharge(ctx, tx, actor, *session, input.StoreID, saleID, exchangeID, input.Charge.CustomerID, difference, applied); err != nil {
				return err
			}
			if input.Charge.OnCredit {
				if err := postExchangeCredit(ctx, tx, actor, input.StoreID, saleID, exchangeID, input.Charge.CustomerID, creditBalance); err != nil {
					return err
				}
			}
		}
		// The colon keeps generated keys outside the public idempotency key namespaces.
		if creditAmount > 0 {
			if _, err := postReturnDebtCredit(ctx, tx, actor, input.StoreID, saleID, returnID,
				"exchange-debt-credit:"+exchangeID, creditAmount, balance); err != nil {
				return err
			}
		}
		if input.Refund != nil {
			if _, err := postReturnRefund(ctx, tx, actor, *session, input.StoreID, saleID, returnID,
				"exchange-refund:"+exchangeID, money.Format(refundAmount), refundParts, cashRefund, refundSources, input.Refund.CustomerID); err != nil {
				return err
			}
		}
		result, err = readExchange(ctx, tx, actor.TenantID, input.StoreID, saleID, exchangeID)
		return err
	}()
	return result, err
}

// normalizeExchangeInput sorts and validates replacements, charge, refund and
// debt credit so equal requests produce the same idempotency hash.
func normalizeExchangeInput(input *ReturnExchangeInput) (int64, []PaymentInput, error) {
	input.Items = slices.Clone(input.Items)
	slices.SortFunc(input.Items, func(a, b ItemInput) int { return cmp.Compare(a.VariantID, b.VariantID) })
	for index := range input.Items {
		item := &input.Items[index]
		if !validID(item.VariantID) || !validExchangeAdjustment(item.DiscountPercent, input.Direct) || item.Quantity <= 0 ||
			!normalizeAmount(&item.ExpectedPrice) || (index > 0 && item.VariantID == input.Items[index-1].VariantID) {
			return 0, nil, ErrExchangeInvalid
		}
	}
	var chargePayments []PaymentInput
	if input.Charge != nil {
		charge := *input.Charge
		split := charge.Payments != nil || charge.OnCredit && charge.Method == ""
		if !validID(charge.SessionID) || (split && (charge.Method != "" || charge.Amount != "" || charge.CashReceived != nil)) ||
			charge.CustomerID != "" && !validID(charge.CustomerID) {
			return 0, nil, ErrExchangeInvalid
		}
		paymentInput := Input{Payments: charge.Payments, OnCredit: charge.OnCredit}
		if !split {
			paymentInput.Payments = []PaymentInput{charge.PaymentInput}
		}
		usesCredit := func(payment PaymentInput) bool { return payment.Method == storeCredit }
		if normalizePaymentInput(&paymentInput) != nil ||
			charge.CustomerID != "" && !charge.OnCredit && !slices.ContainsFunc(paymentInput.Payments, usesCredit) {
			return 0, nil, ErrExchangeInvalid
		}
		chargePayments = paymentInput.Payments
		if split {
			charge.Payments = chargePayments
			if charge.Payments == nil {
				charge.Payments = []PaymentInput{}
			}
		} else {
			charge.PaymentInput = chargePayments[0]
		}
		input.Charge = &charge
	}
	if input.Refund != nil {
		refund := *input.Refund
		refundInput := ReturnRefundInput{Payments: refund.Payments, CustomerID: refund.CustomerID}
		if input.Charge != nil || !validID(refund.SessionID) || len(refund.Payments) == 0 || normalizeRefundInput(&refundInput) != nil {
			return 0, nil, ErrExchangeInvalid
		}
		refund.Payments = refundInput.Payments
		input.Refund = &refund
	}
	var creditAmount int64
	if input.DebtCreditAmount != nil {
		var valid bool
		creditAmount, valid = money.Parse(*input.DebtCreditAmount)
		if !valid || creditAmount == 0 || input.Charge != nil {
			return 0, nil, ErrExchangeInvalid
		}
		canonical := money.Format(creditAmount)
		input.DebtCreditAmount = &canonical
	}
	return creditAmount, chargePayments, nil
}

func validExchangeAdjustment(percent int32, direct bool) bool {
	return percent >= -maxExchangeSurcharge && percent <= maxExchangeDiscount && (!direct || percent == 0)
}

// quoteExchange prices the replacements at today's price with the discount or
// surcharge of each one. A direct exchange prices them at exactly the value of
// what comes back. Lowering a price below the list needs the discount permission.
func quoteExchange(ctx context.Context, tx pgx.Tx, actor auth.Identity, storeID string, items []ItemInput, direct bool, reference int64) ([]Item, int64, error) {
	lines, total, err := quote(ctx, tx, actor, Input{StoreID: storeID, Items: items})
	if err != nil {
		return nil, 0, err
	}
	discounted := slices.ContainsFunc(items, func(item ItemInput) bool { return item.DiscountPercent > 0 })
	if direct && total != reference {
		discounted = discounted || total > reference
		if lines, err = directPrices(lines, total, reference); err != nil {
			return nil, 0, err
		}
		total = reference
	}
	if discounted {
		allowed, err := cash.CanDiscount(ctx, tx, actor)
		if err != nil {
			return nil, 0, err
		}
		if !allowed {
			return nil, 0, auth.ErrForbidden
		}
	}
	return lines, total, nil
}

// directPrices spreads target over the lines in proportion to their value, in
// whole cents per unit; what cannot be split evenly goes to a line that takes it exactly.
func directPrices(lines []Item, total, target int64) ([]Item, error) {
	if total <= 0 {
		return nil, ErrExchangeDirect
	}
	out := slices.Clone(lines)
	units := make([]int64, len(out))
	var assigned int64
	for index, line := range out {
		unit, _ := money.Parse(line.UnitPrice)
		share := new(big.Int).Mul(big.NewInt(unit), big.NewInt(target))
		units[index] = share.Quo(share, big.NewInt(total)).Int64()
		assigned += units[index] * int64(line.Quantity)
	}
	rest := target - assigned
	if rest != 0 {
		placed := false
		for index, line := range out {
			if rest%int64(line.Quantity) == 0 {
				units[index] += rest / int64(line.Quantity)
				placed = true
				break
			}
		}
		if !placed {
			return nil, ErrExchangeDirect
		}
	}
	for index := range out {
		if out[index].ListUnitPrice == nil {
			list := out[index].UnitPrice
			out[index].ListUnitPrice = &list
		}
		out[index].UnitPrice = money.Format(units[index])
	}
	return out, nil
}
