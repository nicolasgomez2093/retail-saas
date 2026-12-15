// Package payments keeps the commerce-wide discount or surcharge for each payment method.
package payments

import (
	"context"
	"encoding/json"
	"errors"

	"retail-platform/api/internal/modules/auth"
	"retail-platform/api/internal/modules/tenancy"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Methods a whole-cart percent can be set for (sales on credit have no paying method).
var Methods = []string{"cash", "debit", "credit", "transfer", "qr"}

var ErrInvalid = errors.New("cada porcentaje tiene que estar entre −50 y 50, en números enteros")

// Adjustments maps a payment method to its percent: negative is a discount, positive a surcharge.
type Adjustments map[string]int32

type Service struct{ db *pgxpool.Pool }

func New(db *pgxpool.Pool) Service { return Service{db: db} }

// Get is readable by every active user of the commerce: whoever sells needs to apply it.
func (s Service) Get(ctx context.Context, actor auth.Identity) (Adjustments, error) {
	var raw []byte
	err := s.db.QueryRow(ctx, `SELECT t.payment_adjustments FROM tenants t JOIN users u ON u.tenant_id=t.id
		WHERE t.id=$1 AND u.id=$2 AND t.status='active' AND u.status='active'`, actor.TenantID, actor.UserID).Scan(&raw)
	if errors.Is(err, pgx.ErrNoRows) {
		return nil, auth.ErrForbidden
	}
	if err != nil {
		return nil, err
	}
	stored := Adjustments{}
	if err := json.Unmarshal(raw, &stored); err != nil {
		return nil, err
	}
	result := Adjustments{}
	for _, method := range Methods {
		result[method] = stored[method]
	}
	return result, nil
}

// Save requires pricing:manage, like the price lists: it changes what customers pay.
func (s Service) Save(ctx context.Context, actor auth.Identity, input Adjustments) (Adjustments, error) {
	clean := Adjustments{}
	for method, percent := range input {
		known := false
		for _, value := range Methods {
			known = known || value == method
		}
		if !known || percent < -50 || percent > 50 {
			return nil, ErrInvalid
		}
		if percent != 0 {
			clean[method] = percent
		}
	}
	raw, err := json.Marshal(clean)
	if err != nil {
		return nil, err
	}
	err = pgx.BeginTxFunc(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) error {
		if err := tenancy.LockActive(ctx, tx, actor.TenantID); err != nil {
			return err
		}
		allowed, err := CanManagePricing(ctx, tx, actor)
		if err != nil {
			return err
		}
		if !allowed {
			return auth.ErrForbidden
		}
		_, err = tx.Exec(ctx, `UPDATE tenants SET payment_adjustments=$2::jsonb WHERE id=$1`, actor.TenantID, string(raw))
		return err
	})
	if err != nil {
		return nil, err
	}
	return s.Get(ctx, actor)
}

// WholesaleSettings: the cash discount for wholesale sales, and from how many units a sale is wholesale (0 = only
// for customers marked as wholesale). Wholesale sales are paid in cash; with another method the general percent applies.
type WholesaleSettings struct {
	CashPercent int32 `json:"cashPercent"`
	MinUnits    int32 `json:"minUnits"`
}

var ErrWholesaleInvalid = errors.New("el descuento mayorista va de 0 a 50 % y la cantidad mínima de 0 a 10000 prendas")

func (s Service) GetWholesale(ctx context.Context, actor auth.Identity) (WholesaleSettings, error) {
	var result WholesaleSettings
	err := s.db.QueryRow(ctx, `SELECT coalesce((t.wholesale_payment_adjustments->>'cash')::int,0), t.wholesale_min_units
		FROM tenants t JOIN users u ON u.tenant_id=t.id
		WHERE t.id=$1 AND u.id=$2 AND t.status='active' AND u.status='active'`, actor.TenantID, actor.UserID).Scan(&result.CashPercent, &result.MinUnits)
	if errors.Is(err, pgx.ErrNoRows) {
		return result, auth.ErrForbidden
	}
	return result, err
}

func (s Service) SaveWholesale(ctx context.Context, actor auth.Identity, input WholesaleSettings) (WholesaleSettings, error) {
	if input.CashPercent < -50 || input.CashPercent > 0 || input.MinUnits < 0 || input.MinUnits > 10000 {
		return WholesaleSettings{}, ErrWholesaleInvalid
	}
	adjustments := Adjustments{}
	if input.CashPercent != 0 {
		adjustments["cash"] = input.CashPercent
	}
	raw, err := json.Marshal(adjustments)
	if err != nil {
		return WholesaleSettings{}, err
	}
	err = pgx.BeginTxFunc(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) error {
		if err := tenancy.LockActive(ctx, tx, actor.TenantID); err != nil {
			return err
		}
		allowed, err := CanManagePricing(ctx, tx, actor)
		if err != nil {
			return err
		}
		if !allowed {
			return auth.ErrForbidden
		}
		_, err = tx.Exec(ctx, `UPDATE tenants SET wholesale_payment_adjustments=$2::jsonb, wholesale_min_units=$3 WHERE id=$1`,
			actor.TenantID, string(raw), input.MinUnits)
		return err
	})
	if err != nil {
		return WholesaleSettings{}, err
	}
	return s.GetWholesale(ctx, actor)
}

// CanManagePricing tells whether the actor may change what customers pay (price lists, these percents,
// and which customers are wholesale).
func CanManagePricing(ctx context.Context, tx pgx.Tx, actor auth.Identity) (bool, error) {
	var allowed bool
	err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_code=ur.role_code
		JOIN users u ON (u.tenant_id,u.id)=(ur.tenant_id,ur.user_id)
		WHERE ur.tenant_id=$1 AND ur.user_id=$2 AND rp.permission_code='pricing:manage' AND u.status='active')`,
		actor.TenantID, actor.UserID).Scan(&allowed)
	return allowed, err
}
