package sales

import (
	"context"
	"errors"
	"strings"
	"time"
	"unicode/utf8"

	"retail-platform/api/internal/modules/auth"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
)

var ErrVoidReason = errors.New("escribí por qué se anula la venta (entre 3 y 200 letras)")
var ErrVoidClosed = errors.New("la venta es de una caja ya cerrada: hacé un cambio o devolución")
var ErrVoidBlocked = errors.New("la venta tiene un cambio, una seña o abonos de fiado: resolvelo con cambio o devolución")
var ErrVoidStock = errors.New("las prendas devueltas de esta venta ya se volvieron a vender: no se puede anular")
var ErrVoidCash = errors.New("en la caja no queda el efectivo de esta venta: no se puede anular")

// VoidResult is what the screen needs to confirm the void.
type VoidResult struct {
	SaleID string `json:"saleId"`
	Number string `json:"number"`
	Total  string `json:"total"`
}

// Void deletes a sale entered by mistake, with what it moved: stock goes back, its cash leaves the open cash session,
// a fiado without payments and a return of it disappear. Only the owner can, and only while its cash session is open,
// so a closed count never changes. A copy of everything deleted stays in sale_voids.
func (s Service) Void(ctx context.Context, actor auth.Identity, storeID, id, reason string) (VoidResult, error) {
	reason = strings.TrimSpace(reason)
	if !validID(storeID) || !validID(id) {
		return VoidResult{}, ErrInvalid
	}
	if n := utf8.RuneCountInString(reason); n < 3 || n > 200 {
		return VoidResult{}, ErrVoidReason
	}
	var result VoidResult
	err := s.cash.WriteStoreSales(ctx, actor, storeID, func(tx pgx.Tx, _ bool) error {
		allowed, err := hasPermission(ctx, tx, actor, "sales:void")
		if err != nil {
			return err
		}
		if !allowed {
			return auth.ErrForbidden
		}
		removed, err := removeSale(ctx, tx, actor, storeID, id)
		if err != nil {
			return err
		}
		result = VoidResult{SaleID: id, Number: removed.Number, Total: removed.Total}
		if err := requireCashNotNegative(ctx, tx, actor, removed.SessionID); err != nil {
			return err
		}
		_, err = tx.Exec(ctx, `INSERT INTO sale_voids(tenant_id,store_id,sale_id,sale_number,total,reason,snapshot,voided_by)
			VALUES ($1,$2,$3,$4::bigint,$5::numeric,$6,$7,$8)`,
			actor.TenantID, storeID, id, removed.Number, removed.Total, reason, removed.Snapshot, actor.UserID)
		return err
	})
	return result, err
}

func hasPermission(ctx context.Context, tx pgx.Tx, actor auth.Identity, permission string) (bool, error) {
	var allowed bool
	err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_code=ur.role_code
		JOIN users u ON (u.tenant_id,u.id)=(ur.tenant_id,ur.user_id)
		WHERE ur.tenant_id=$1 AND ur.user_id=$2 AND rp.permission_code=$3 AND u.status='active')`,
		actor.TenantID, actor.UserID, permission).Scan(&allowed)
	return allowed, err
}

// removedSale is what a deleted sale was, to keep it in the record of the void or the correction.
type removedSale struct {
	Number, Total, SessionID string
	CreatedAt                time.Time
	Snapshot                 []byte
}

// removeSale deletes a sale of an open cash session with everything it moved, undoing its stock. It refuses sales
// with exchanges, a reservation or fiado payments. The caller checks the permission and the cash left in the drawer.
func removeSale(ctx context.Context, tx pgx.Tx, actor auth.Identity, storeID, id string) (removedSale, error) {
	var removed removedSale
	err := tx.QueryRow(ctx, `SELECT s.sale_number::text,s.total::text,s.cash_session_id,s.created_at FROM sales s
		WHERE s.tenant_id=$1 AND s.store_id=$2 AND s.id=$3 FOR UPDATE`, actor.TenantID, storeID, id).
		Scan(&removed.Number, &removed.Total, &removed.SessionID, &removed.CreatedAt)
	if errors.Is(err, pgx.ErrNoRows) {
		return removed, ErrNotFound
	}
	if err != nil {
		return removed, err
	}
	var status string
	// Lock the session so it cannot be closed half way.
	if err := tx.QueryRow(ctx, "SELECT status FROM cash_sessions WHERE tenant_id=$1 AND id=$2 FOR UPDATE",
		actor.TenantID, removed.SessionID).Scan(&status); err != nil {
		return removed, err
	}
	if status != "OPEN" {
		return removed, ErrVoidClosed
	}
	var blocked bool
	if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM sale_return_exchanges WHERE tenant_id=$1 AND sale_id=$2)
		OR EXISTS(SELECT 1 FROM sale_return_debt_credits WHERE tenant_id=$1 AND sale_id=$2)
		OR EXISTS(SELECT 1 FROM reservations WHERE tenant_id=$1 AND sale_id=$2)
		OR EXISTS(SELECT 1 FROM receivables r JOIN receivable_payments p ON (p.tenant_id,p.store_id,p.receivable_id)=(r.tenant_id,r.store_id,r.id)
			WHERE r.tenant_id=$1 AND r.sale_id=$2)
		OR EXISTS(SELECT 1 FROM receivables WHERE tenant_id=$1 AND sale_id=$2 AND exchange_id IS NOT NULL)`,
		actor.TenantID, id).Scan(&blocked); err != nil {
		return removed, err
	}
	if blocked {
		return removed, ErrVoidBlocked
	}
	if err := tx.QueryRow(ctx, `SELECT jsonb_build_object(
		'sale', (SELECT to_jsonb(s) - 'request_hash' FROM sales s WHERE s.tenant_id=$1 AND s.id=$2),
		'items', (SELECT coalesce(jsonb_agg(to_jsonb(i)),'[]') FROM sale_items i WHERE i.tenant_id=$1 AND i.sale_id=$2),
		'payments', (SELECT coalesce(jsonb_agg(to_jsonb(p)),'[]') FROM sale_payments p WHERE p.tenant_id=$1 AND p.sale_id=$2),
		'returns', (SELECT coalesce(jsonb_agg(to_jsonb(r)),'[]') FROM sale_returns r WHERE r.tenant_id=$1 AND r.sale_id=$2),
		'returnItems', (SELECT coalesce(jsonb_agg(to_jsonb(r)),'[]') FROM sale_return_items r WHERE r.tenant_id=$1 AND r.sale_id=$2),
		'refunds', (SELECT coalesce(jsonb_agg(to_jsonb(r)),'[]') FROM sale_return_refunds r WHERE r.tenant_id=$1 AND r.sale_id=$2),
		'receivables', (SELECT coalesce(jsonb_agg(to_jsonb(r)),'[]') FROM receivables r WHERE r.tenant_id=$1 AND r.sale_id=$2),
		'stockMovements', (SELECT coalesce(jsonb_agg(to_jsonb(m)),'[]') FROM stock_movements m WHERE m.tenant_id=$1 AND m.sale_id=$2),
		'customerCredit', (SELECT coalesce(jsonb_agg(to_jsonb(m)),'[]') FROM customer_credit_movements m WHERE m.tenant_id=$1 AND m.sale_id=$2),
		'cashMovements', (SELECT coalesce(jsonb_agg(to_jsonb(m)),'[]') FROM cash_movements m WHERE m.tenant_id=$1 AND m.sale_id=$2))`,
		actor.TenantID, id).Scan(&removed.Snapshot); err != nil {
		return removed, err
	}
	if _, err := tx.Exec(ctx, "SELECT set_config('retail.sale_void',$1,true)", id); err != nil {
		return removed, err
	}
	// Undo on the balances what the sale and its returns moved, then delete the movements themselves.
	if _, err := tx.Exec(ctx, `UPDATE stock_balances b SET quantity_on_hand=b.quantity_on_hand-m.delta
		FROM (SELECT location_id,variant_id,sum(quantity_delta)::integer AS delta FROM stock_movements
			WHERE tenant_id=$1 AND sale_id=$2 GROUP BY location_id,variant_id) m
		WHERE b.tenant_id=$1 AND b.location_id=m.location_id AND b.variant_id=m.variant_id AND m.delta<>0`,
		actor.TenantID, id); err != nil {
		var check *pgconn.PgError
		if errors.As(err, &check) && check.Code == "23514" {
			return removed, ErrVoidStock
		}
		return removed, err
	}
	if err := removeSaleCredit(ctx, tx, actor.TenantID, id); err != nil {
		return removed, err
	}
	for _, statement := range []string{
		`DELETE FROM sale_return_refund_charge_allocations WHERE tenant_id=$1 AND refund_id IN (SELECT id FROM sale_return_refunds WHERE tenant_id=$1 AND sale_id=$2)`,
		`DELETE FROM sale_return_refund_allocations WHERE tenant_id=$1 AND refund_id IN (SELECT id FROM sale_return_refunds WHERE tenant_id=$1 AND sale_id=$2)`,
		`DELETE FROM cash_movements WHERE tenant_id=$1 AND sale_id=$2`,
		`DELETE FROM stock_movements WHERE tenant_id=$1 AND sale_id=$2`,
		`DELETE FROM sale_return_items WHERE tenant_id=$1 AND sale_id=$2`,
		`DELETE FROM sale_return_refunds WHERE tenant_id=$1 AND sale_id=$2`,
		`DELETE FROM sale_returns WHERE tenant_id=$1 AND sale_id=$2`,
		`DELETE FROM receivables WHERE tenant_id=$1 AND sale_id=$2`,
		`DELETE FROM sale_payments WHERE tenant_id=$1 AND sale_id=$2`,
		`DELETE FROM sale_items WHERE tenant_id=$1 AND sale_id=$2`,
		`DELETE FROM sales WHERE tenant_id=$1 AND id=$2`,
	} {
		if _, err := tx.Exec(ctx, statement, actor.TenantID, id); err != nil {
			return removed, err
		}
	}
	_, err = tx.Exec(ctx, "SELECT set_config('retail.sale_void','',true)")
	return removed, err
}

// requireCashNotNegative: after taking a sale out, the drawer cannot be left owing cash (it was already withdrawn).
func requireCashNotNegative(ctx context.Context, tx pgx.Tx, actor auth.Identity, sessionID string) error {
	var negative bool
	if err := tx.QueryRow(ctx, `SELECT cs.opening_cash+coalesce((SELECT sum(m.amount) FROM cash_movements m
		WHERE m.tenant_id=cs.tenant_id AND m.cash_session_id=cs.id),0) < 0 FROM cash_sessions cs WHERE cs.tenant_id=$1 AND cs.id=$2`,
		actor.TenantID, sessionID).Scan(&negative); err != nil {
		return err
	}
	if negative {
		return ErrVoidCash
	}
	return nil
}
