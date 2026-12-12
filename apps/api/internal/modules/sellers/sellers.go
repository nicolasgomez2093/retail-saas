// Package sellers keeps the people who sell in the shop. They are names, not users: the shop computer
// stays signed in with one account and each sale says who sold it.
package sellers

import (
	"context"
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"

	"retail-platform/api/internal/modules/auth"
	"retail-platform/api/internal/modules/tenancy"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Limit keeps the selector at the till readable.
const Limit = 30

var (
	ErrName      = errors.New("poné un nombre de hasta 40 caracteres")
	ErrDuplicate = errors.New("ya hay un vendedor con ese nombre")
	ErrNotFound  = errors.New("el vendedor no existe")
	ErrLimit     = errors.New("el comercio puede tener hasta 30 vendedores activos")
	ErrInvalid   = errors.New("revisá los datos del vendedor")
	ErrPercent   = errors.New("el porcentaje va de 0 a 100, con hasta dos decimales")
)

var percentPattern = regexp.MustCompile(`^\d{1,3}([.,]\d{1,2})?$`)

// cleanPercent accepts «5», «7,5» or «7.50» and returns it with a dot.
func cleanPercent(raw string) (string, error) {
	raw = strings.TrimSpace(strings.TrimSuffix(strings.TrimSpace(raw), "%"))
	if !percentPattern.MatchString(raw) {
		return "", ErrPercent
	}
	raw = strings.Replace(raw, ",", ".", 1)
	var whole int
	for _, digit := range strings.SplitN(raw, ".", 2)[0] {
		whole = whole*10 + int(digit-'0')
	}
	if whole > 100 || whole == 100 && strings.Contains(raw, ".") && strings.Trim(strings.SplitN(raw, ".", 2)[1], "0") != "" {
		return "", ErrPercent
	}
	return raw, nil
}

// SetDefaultPercent sets the commission percent of every seller without their own.
func (s Service) SetDefaultPercent(ctx context.Context, actor auth.Identity, raw string) (string, error) {
	percent, err := cleanPercent(raw)
	if err != nil {
		return "", err
	}
	var result string
	err = s.managed(ctx, actor, func(tx pgx.Tx) error {
		return tx.QueryRow(ctx, `UPDATE tenants SET seller_commission_percent=$2::text::numeric WHERE id=$1
			RETURNING seller_commission_percent::text`, actor.TenantID, percent).Scan(&result)
	})
	return result, err
}

type Seller struct {
	ID     string `json:"id"`
	Name   string `json:"name"`
	Status string `json:"status"`
	// CommissionPercent is the seller's own percent; nil uses the commerce's percent.
	CommissionPercent *string `json:"commissionPercent"`
}

type List struct {
	Items     []Seller `json:"items"`
	CanManage bool     `json:"canManage"`
	// DefaultCommissionPercent applies to every seller without their own. Only for whoever manages.
	DefaultCommissionPercent *string `json:"defaultCommissionPercent,omitempty"`
}

type Changes struct {
	Name   *string `json:"name"`
	Status *string `json:"status"`
	// CommissionPercent: absent keeps it, null goes back to the commerce's percent, a value sets the seller's own.
	CommissionPercent json.RawMessage `json:"commissionPercent"`
}

type Service struct{ db *pgxpool.Pool }

func New(db *pgxpool.Pool) Service { return Service{db: db} }

type querier interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}

// access says whether the actor is an active user of an active commerce, and whether they manage it.
func access(ctx context.Context, q querier, actor auth.Identity) (active, manage bool, err error) {
	err = q.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM users u JOIN tenants t ON t.id=u.tenant_id
			WHERE u.tenant_id=$1 AND u.id=$2 AND u.status='active' AND t.status='active'),
		EXISTS(SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_code=ur.role_code
			JOIN users u ON (u.tenant_id,u.id)=(ur.tenant_id,ur.user_id)
			WHERE ur.tenant_id=$1 AND ur.user_id=$2 AND rp.permission_code='users:manage_tenant' AND u.status='active')`,
		actor.TenantID, actor.UserID).Scan(&active, &manage)
	return active, manage && active, err
}

func cleanName(name string) (string, error) {
	name = strings.Join(strings.Fields(name), " ")
	if name == "" || utf8.RuneCountInString(name) > 40 || strings.IndexFunc(name, unicode.IsControl) >= 0 {
		return "", ErrName
	}
	return name, nil
}

func validID(id string) bool {
	var uuid pgtype.UUID
	return len(id) == 36 && uuid.Scan(id) == nil && uuid.String() == id
}

func duplicate(err error) bool {
	var pgErr *pgconn.PgError
	return errors.As(err, &pgErr) && pgErr.Code == "23505"
}

// List is readable by every active user: the till needs it. Active sellers come first, by name.
func (s Service) List(ctx context.Context, actor auth.Identity) (List, error) {
	active, manage, err := access(ctx, s.db, actor)
	if err != nil {
		return List{}, err
	}
	if !active {
		return List{}, auth.ErrForbidden
	}
	rows, err := s.db.Query(ctx, `SELECT id::text,name,status,CASE WHEN $2 THEN commission_percent::text END FROM sellers WHERE tenant_id=$1
		ORDER BY status='inactive', lower(name)`, actor.TenantID, manage)
	if err != nil {
		return List{}, err
	}
	items, err := pgx.CollectRows(rows, pgx.RowToStructByPos[Seller])
	if err != nil {
		return List{}, err
	}
	result := List{Items: items, CanManage: manage}
	if manage {
		var percent string
		if err := s.db.QueryRow(ctx, `SELECT seller_commission_percent::text FROM tenants WHERE id=$1`, actor.TenantID).Scan(&percent); err != nil {
			return List{}, err
		}
		result.DefaultCommissionPercent = &percent
	}
	return result, nil
}

func (s Service) managed(ctx context.Context, actor auth.Identity, write func(pgx.Tx) error) error {
	return pgx.BeginTxFunc(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) error {
		if err := tenancy.LockActive(ctx, tx, actor.TenantID); err != nil {
			return err
		}
		_, manage, err := access(ctx, tx, actor)
		if err != nil {
			return err
		}
		if !manage {
			return auth.ErrForbidden
		}
		return write(tx)
	})
}

func activeCount(ctx context.Context, tx pgx.Tx, tenantID string) (int, error) {
	var count int
	err := tx.QueryRow(ctx, `SELECT count(*) FROM sellers WHERE tenant_id=$1 AND status='active'`, tenantID).Scan(&count)
	return count, err
}

// Create requires users:manage_tenant (whoever administers the commerce).
func (s Service) Create(ctx context.Context, actor auth.Identity, name string) (Seller, error) {
	name, err := cleanName(name)
	if err != nil {
		return Seller{}, err
	}
	var result Seller
	err = s.managed(ctx, actor, func(tx pgx.Tx) error {
		if count, err := activeCount(ctx, tx, actor.TenantID); err != nil {
			return err
		} else if count >= Limit {
			return ErrLimit
		}
		err := tx.QueryRow(ctx, `INSERT INTO sellers(tenant_id,name) VALUES ($1,$2) RETURNING id::text,name,status,commission_percent::text`,
			actor.TenantID, name).Scan(&result.ID, &result.Name, &result.Status, &result.CommissionPercent)
		if duplicate(err) {
			return ErrDuplicate
		}
		return err
	})
	return result, err
}

// Update renames a seller or turns them active or inactive. Past sales keep the name they had.
func (s Service) Update(ctx context.Context, actor auth.Identity, id string, changes Changes) (Seller, error) {
	setPercent := len(changes.CommissionPercent) > 0
	var percent *string
	if setPercent && string(changes.CommissionPercent) != "null" {
		var raw string
		if json.Unmarshal(changes.CommissionPercent, &raw) != nil {
			return Seller{}, ErrPercent
		}
		clean, err := cleanPercent(raw)
		if err != nil {
			return Seller{}, err
		}
		percent = &clean
	}
	if !validID(id) || changes.Name == nil && changes.Status == nil && !setPercent ||
		changes.Status != nil && *changes.Status != "active" && *changes.Status != "inactive" {
		return Seller{}, ErrInvalid
	}
	if changes.Name != nil {
		name, err := cleanName(*changes.Name)
		if err != nil {
			return Seller{}, err
		}
		changes.Name = &name
	}
	var result Seller
	err := s.managed(ctx, actor, func(tx pgx.Tx) error {
		var current string
		if err := tx.QueryRow(ctx, `SELECT status FROM sellers WHERE tenant_id=$1 AND id=$2 FOR UPDATE`, actor.TenantID, id).Scan(&current); errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		} else if err != nil {
			return err
		}
		if changes.Status != nil && *changes.Status == "active" && current != "active" {
			if count, err := activeCount(ctx, tx, actor.TenantID); err != nil {
				return err
			} else if count >= Limit {
				return ErrLimit
			}
		}
		err := tx.QueryRow(ctx, `UPDATE sellers SET name=COALESCE($3,name),status=COALESCE($4,status),
			commission_percent=CASE WHEN $5 THEN $6::text::numeric ELSE commission_percent END,updated_at=now()
			WHERE tenant_id=$1 AND id=$2 RETURNING id::text,name,status,commission_percent::text`, actor.TenantID, id, changes.Name, changes.Status, setPercent, percent).
			Scan(&result.ID, &result.Name, &result.Status, &result.CommissionPercent)
		if duplicate(err) {
			return ErrDuplicate
		}
		return err
	})
	return result, err
}
