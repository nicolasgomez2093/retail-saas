package cash

import (
	"context"
	"time"

	"retail-platform/api/internal/modules/auth"

	"github.com/jackc/pgx/v5"
)

// EntryDetail says what a line of the register belongs to: which sale, whose it is and what was taken or returned.
type EntryDetail struct {
	SaleID     *string `json:"saleId"`
	SaleNumber *string `json:"saleNumber"`
	// CanOpenSale is false when the sale belongs to a session this person cannot see.
	CanOpenSale bool   `json:"canOpenSale"`
	Customer    string `json:"customer"`
	Products    string `json:"products"`
	Returned    string `json:"returned"`
	RecordedBy  string `json:"recordedBy"`
}

// Entry is one payment of the session, or one sale on credit when the method is on_credit.
type Entry struct {
	Kind      string      `json:"kind"`
	Amount    string      `json:"amount"`
	CreatedAt time.Time   `json:"createdAt"`
	Detail    EntryDetail `json:"detail"`
}

type EntryPage struct {
	Items   []Entry `json:"items"`
	HasMore bool    `json:"hasMore"`
}

const entryPageSize = 100

// entryDetail describes the rows of a relation x(sale_id,exchange_id,return_id,reservation_id,actor_id).
// $1 tenant, $3 supervise, $4 user. Exchanges list what was taken, refunds only what came back.
const entryDetailFields = `s.id::text,s.sale_number::text,coalesce($3 OR sc.opened_by=$4,false),
	coalesce((SELECT c.name FROM sale_return_refunds f JOIN customer_credit_movements m ON (m.tenant_id,m.refund_id)=(f.tenant_id,f.id)
			JOIN customers c ON (c.tenant_id,c.id)=(m.tenant_id,m.customer_id) WHERE (f.tenant_id,f.return_id)=($1,x.return_id)),
		(SELECT c.name FROM customer_credit_movements m JOIN customers c ON (c.tenant_id,c.id)=(m.tenant_id,m.customer_id)
			WHERE (m.tenant_id,m.exchange_id)=($1,x.exchange_id)),
		(SELECT c.name FROM receivables r JOIN customers c ON (c.tenant_id,c.id)=(r.tenant_id,r.customer_id)
			WHERE (r.tenant_id,r.sale_id)=(s.tenant_id,s.id) ORDER BY r.exchange_id NULLS FIRST LIMIT 1),
		(SELECT c.name FROM reservations v JOIN customers c ON (c.tenant_id,c.id)=(v.tenant_id,v.customer_id)
			WHERE v.tenant_id=$1 AND (v.id=x.reservation_id OR v.sale_id=s.id) LIMIT 1),
		NULLIF(s.customer_name_snapshot,''),''),
	coalesce(CASE
		WHEN x.exchange_id IS NOT NULL THEN (SELECT string_agg(concat_ws(' ',i.product_name,NULLIF(i.size,''),NULLIF(i.color,''))||' ×'||i.quantity,', ' ORDER BY i.product_name,i.sku)
			FROM sale_return_exchange_items i WHERE (i.tenant_id,i.exchange_id)=($1,x.exchange_id))
		WHEN x.return_id IS NOT NULL THEN NULL
		WHEN x.reservation_id IS NOT NULL THEN (SELECT string_agg(concat_ws(' ',i.product_name,NULLIF(i.size,''),NULLIF(i.color,''))||' ×'||i.quantity,', ' ORDER BY i.product_name,i.sku)
			FROM reservation_items i WHERE (i.tenant_id,i.reservation_id)=($1,x.reservation_id))
		ELSE (SELECT string_agg(concat_ws(' ',i.product_name,NULLIF(i.size,''),NULLIF(i.color,''))||' ×'||i.quantity,', ' ORDER BY i.product_name,i.sku)
			FROM sale_items i WHERE (i.tenant_id,i.sale_id)=($1,x.sale_id)) END,''),
	coalesce((SELECT string_agg(concat_ws(' ',p.name,NULLIF(v.size,''),NULLIF(v.color,''))||' ×'||i.quantity,', ' ORDER BY p.name,v.sku)
		FROM sale_return_items i JOIN product_variants v ON (v.tenant_id,v.id)=(i.tenant_id,i.variant_id)
		JOIN products p ON (p.tenant_id,p.id)=(v.tenant_id,v.product_id)
		WHERE (i.tenant_id,i.return_id)=($1,x.return_id)),''),
	coalesce(u.name,'')`

const entryDetailJoins = `
	LEFT JOIN sales s ON (s.tenant_id,s.id)=($1,x.sale_id)
	LEFT JOIN cash_sessions sc ON (sc.tenant_id,sc.id)=(s.tenant_id,s.cash_session_id)
	LEFT JOIN users u ON (u.tenant_id,u.id)=($1,x.actor_id)`

// sessionEntries lists the same money as sessionMoney, line by line, plus what was sold on credit.
// $1 tenant, $2 session, $5 method.
const sessionEntries = `WITH x AS (
		SELECT 'sale' AS kind,sp.method,sp.amount,s.created_at,s.id AS sale_id,NULL::uuid AS exchange_id,NULL::uuid AS return_id,
			NULL::uuid AS reservation_id,s.created_by AS actor_id
		FROM sales s JOIN sale_payments sp ON (sp.tenant_id,sp.sale_id)=(s.tenant_id,s.id)
		WHERE s.tenant_id=$1 AND s.cash_session_id=$2 AND sp.amount>0
		UNION ALL
		SELECT 'on_credit','on_credit',r.original_amount,s.created_at,s.id,NULL,NULL,NULL,s.created_by
		FROM sales s JOIN receivables r ON (r.tenant_id,r.store_id,r.sale_id)=(s.tenant_id,s.store_id,s.id) AND r.exchange_id IS NULL
		WHERE s.tenant_id=$1 AND s.cash_session_id=$2
		UNION ALL
		SELECT 'deposit',d.method,d.amount,d.created_at,b.sale_id,NULL,NULL,d.reservation_id,d.created_by
		FROM reservation_deposits d JOIN reservations b ON (b.tenant_id,b.id)=(d.tenant_id,d.reservation_id)
		WHERE d.tenant_id=$1 AND d.cash_session_id=$2
		UNION ALL
		SELECT 'receivable',p.method,p.amount,p.created_at,r.sale_id,NULL,NULL,NULL,p.created_by
		FROM receivable_payments p JOIN receivables r ON (r.tenant_id,r.store_id,r.id)=(p.tenant_id,p.store_id,p.receivable_id)
		WHERE p.tenant_id=$1 AND p.cash_session_id=$2
		UNION ALL
		SELECT 'exchange',cp.method,cp.amount,e.created_at,e.sale_id,e.id,e.return_id,NULL,e.created_by
		FROM sale_return_exchange_charge_payments cp
		JOIN sale_return_exchange_charges ch ON (ch.tenant_id,ch.exchange_id)=(cp.tenant_id,cp.exchange_id)
		JOIN sale_return_exchanges e ON (e.tenant_id,e.id)=(ch.tenant_id,ch.exchange_id)
		WHERE ch.tenant_id=$1 AND ch.cash_session_id=$2
		UNION ALL
		SELECT 'refund',a.method,-a.amount,f.created_at,f.sale_id,NULL,f.return_id,NULL,f.created_by
		FROM sale_return_refund_allocations a JOIN sale_return_refunds f ON (f.tenant_id,f.id)=(a.tenant_id,a.refund_id)
		WHERE f.tenant_id=$1 AND f.cash_session_id=$2
	)`

// Entries answers «what is this total made of» for one payment method of the session, newest first.
func (s Service) Entries(ctx context.Context, actor auth.Identity, storeID, id, method string, offset int) (EntryPage, error) {
	switch method {
	case "cash", "transfer", "debit", "credit", "qr", "on_credit", "store_credit":
	default:
		return EntryPage{}, ErrInvalid
	}
	if !validID(id) || offset < 0 || offset > 100000 {
		return EntryPage{}, ErrInvalid
	}
	var result EntryPage
	err := s.withStore(ctx, actor, storeID, false, func(tx pgx.Tx, scope access) error {
		if _, err := readSession(ctx, tx, actor, storeID, id, scope, false); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, sessionEntries+` SELECT x.kind,x.amount::text,x.created_at,`+entryDetailFields+` FROM x`+entryDetailJoins+`
			WHERE x.method=$5 ORDER BY x.created_at DESC,s.sale_number DESC NULLS LAST,x.kind,x.amount LIMIT $6 OFFSET $7`,
			actor.TenantID, id, scope.supervise, actor.UserID, method, entryPageSize+1, offset)
		if err != nil {
			return err
		}
		result.Items, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (Entry, error) {
			var entry Entry
			err := row.Scan(append([]any{&entry.Kind, &entry.Amount, &entry.CreatedAt}, entry.Detail.targets()...)...)
			entry.CreatedAt = entry.CreatedAt.UTC()
			return entry, err
		})
		if len(result.Items) > entryPageSize {
			result.Items, result.HasMore = result.Items[:entryPageSize], true
		}
		return err
	})
	return result, err
}

func (d *EntryDetail) targets() []any {
	return []any{&d.SaleID, &d.SaleNumber, &d.CanOpenSale, &d.Customer, &d.Products, &d.Returned, &d.RecordedBy}
}
