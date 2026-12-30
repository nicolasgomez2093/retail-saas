package cash

import (
	"context"
	"errors"
	"strings"
	"time"

	"retail-platform/api/internal/modules/auth"
	"retail-platform/api/internal/platform/money"

	"github.com/jackc/pgx/v5"
)

type MovementInput struct {
	StoreID string `json:"storeId"`
	Type    string `json:"type"`
	Amount  string `json:"amount"`
	Reason  string `json:"reason"`
}

type Movement struct {
	ID        string    `json:"id"`
	SessionID string    `json:"sessionId"`
	ActorID   string    `json:"actorId"`
	Type      string    `json:"type"`
	Amount    string    `json:"amount"`
	Reason    string    `json:"reason"`
	CreatedAt time.Time `json:"createdAt"`
	SaleID    *string   `json:"saleId"`
	// Detail comes only in the list of the session.
	Detail *EntryDetail `json:"detail,omitempty"`
}

type MovementPage struct {
	Items   []Movement `json:"items"`
	Income  string     `json:"income"`
	Outflow string     `json:"outflow"`
	Count   int64      `json:"count"`
}

const movementFields = "id,cash_session_id,actor_id,movement_type,amount::text,reason,created_at,sale_id"

func (s Service) Movements(ctx context.Context, actor auth.Identity, storeID, id string) (MovementPage, error) {
	if !validID(id) {
		return MovementPage{}, ErrInvalid
	}
	var result MovementPage
	err := s.withStore(ctx, actor, storeID, false, func(tx pgx.Tx, scope access) error {
		if _, err := readSession(ctx, tx, actor, storeID, id, scope, false); err != nil {
			return err
		}
		if err := tx.QueryRow(ctx, `SELECT coalesce(sum(amount) FILTER (WHERE amount>0),0.00)::text,
			coalesce(sum(-amount) FILTER (WHERE amount<0),0.00)::text,count(*)
			FROM cash_movements WHERE tenant_id=$1 AND cash_session_id=$2`, actor.TenantID, id).
			Scan(&result.Income, &result.Outflow, &result.Count); err != nil {
			return err
		}
		rows, err := tx.Query(ctx, `WITH x AS (
				SELECT m.id,m.cash_session_id,m.actor_id,m.movement_type,m.amount,m.reason,m.created_at,m.sale_id AS posted_sale_id,
					coalesce(m.sale_id,b.sale_id) AS sale_id,m.exchange_id,coalesce(e.return_id,f.return_id) AS return_id,d.reservation_id
				FROM cash_movements m
				LEFT JOIN sale_return_exchanges e ON (e.tenant_id,e.id)=(m.tenant_id,m.exchange_id)
				LEFT JOIN sale_return_refunds f ON (f.tenant_id,f.id)=(m.tenant_id,m.return_refund_id)
				LEFT JOIN reservation_deposits d ON (d.tenant_id,d.id)=(m.tenant_id,m.reservation_deposit_id)
				LEFT JOIN reservations b ON (b.tenant_id,b.id)=(d.tenant_id,d.reservation_id)
				WHERE m.tenant_id=$1 AND m.cash_session_id=$2 ORDER BY m.created_at DESC,m.id DESC LIMIT 100
			)
			SELECT x.id,x.cash_session_id,x.actor_id,x.movement_type,x.amount::text,x.reason,x.created_at,x.posted_sale_id,`+entryDetailFields+`
			FROM x`+entryDetailJoins+` ORDER BY x.created_at DESC,x.id DESC`, actor.TenantID, id, scope.supervise, actor.UserID)
		if err != nil {
			return err
		}
		result.Items, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (Movement, error) {
			movement := Movement{Detail: &EntryDetail{}}
			err := row.Scan(append(movement.targets(), movement.Detail.targets()...)...)
			movement.CreatedAt = movement.CreatedAt.UTC()
			return movement, err
		})
		return err
	})
	return result, err
}

func (s Service) AddMovement(ctx context.Context, actor auth.Identity, id, key string, input MovementInput) (Movement, error) {
	cents, valid := money.Parse(input.Amount)
	input.Reason = strings.TrimSpace(input.Reason)
	if !valid || cents == 0 || !validID(id) || !keyPattern.MatchString(key) || !validText(input.Reason, 300) ||
		(input.Type != "manual_in" && input.Type != "manual_out") {
		return Movement{}, ErrInvalid
	}
	if input.Type == "manual_out" {
		cents = -cents
	}
	amount := money.Format(cents)
	var result Movement
	err := s.withStore(ctx, actor, input.StoreID, true, func(tx pgx.Tx, scope access) error {
		session, err := readSession(ctx, tx, actor, input.StoreID, id, scope, true)
		if err != nil {
			return err
		}
		prior, err := scanMovement(tx.QueryRow(ctx, "SELECT "+movementFields+" FROM cash_movements WHERE tenant_id=$1 AND idempotency_key=$2",
			actor.TenantID, key))
		if err == nil {
			if prior.SessionID != id || prior.ActorID != actor.UserID || prior.Type != input.Type ||
				prior.Amount != amount || prior.Reason != input.Reason {
				return ErrIdempotency
			}
			result = prior
			return nil
		}
		if !errors.Is(err, pgx.ErrNoRows) {
			return err
		}
		if session.Status != "OPEN" {
			return ErrSessionState
		}
		expected, valid := money.Parse(session.ExpectedCash)
		if !valid || expected+cents < 0 || expected+cents > money.MaxCents {
			return ErrCashBalance
		}
		result, err = scanMovement(tx.QueryRow(ctx, `INSERT INTO cash_movements(tenant_id,cash_session_id,actor_id,movement_type,amount,reason,idempotency_key)
			VALUES ($1,$2,$3,$4,$5::text::numeric,$6,$7) RETURNING `+movementFields,
			actor.TenantID, id, actor.UserID, input.Type, amount, input.Reason, key))
		return err
	})
	return result, err
}

func scanMovement(row pgx.Row) (Movement, error) {
	var movement Movement
	err := row.Scan(movement.targets()...)
	movement.CreatedAt = movement.CreatedAt.UTC()
	return movement, err
}

func (m *Movement) targets() []any {
	return []any{&m.ID, &m.SessionID, &m.ActorID, &m.Type, &m.Amount, &m.Reason, &m.CreatedAt, &m.SaleID}
}
