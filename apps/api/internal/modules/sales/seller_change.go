package sales

import (
	"context"
	"errors"

	"retail-platform/api/internal/modules/auth"

	"github.com/jackc/pgx/v5"
)

// ChangeSeller sets who made a sale: the owner fixes a sale left without seller or with the wrong one. Commissions,
// computed from the sale, follow it. Every change is kept in sale_seller_changes.
func (s Service) ChangeSeller(ctx context.Context, actor auth.Identity, storeID, id, sellerID string) (Sale, error) {
	if !validID(storeID) || !validID(id) || !validID(sellerID) {
		return Sale{}, ErrInvalid
	}
	var result Sale
	err := s.cash.WriteStoreSales(ctx, actor, storeID, func(tx pgx.Tx, supervise bool) error {
		var allowed bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_code=ur.role_code
			JOIN users u ON (u.tenant_id,u.id)=(ur.tenant_id,ur.user_id)
			WHERE ur.tenant_id=$1 AND ur.user_id=$2 AND rp.permission_code='sales:edit' AND u.status='active')`,
			actor.TenantID, actor.UserID).Scan(&allowed); err != nil {
			return err
		}
		if !allowed {
			return auth.ErrForbidden
		}
		var fromID *string
		var fromName string
		err := tx.QueryRow(ctx, `SELECT seller_id::text,seller_name_snapshot FROM sales WHERE tenant_id=$1 AND store_id=$2 AND id=$3 FOR UPDATE`,
			actor.TenantID, storeID, id).Scan(&fromID, &fromName)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		name, err := saleSeller(ctx, tx, actor.TenantID, sellerID)
		if err != nil {
			return err
		}
		if fromID == nil || *fromID != sellerID {
			if _, err := tx.Exec(ctx, "UPDATE sales SET seller_id=$3,seller_name_snapshot=$4 WHERE tenant_id=$1 AND id=$2",
				actor.TenantID, id, sellerID, name); err != nil {
				return err
			}
			if _, err := tx.Exec(ctx, `INSERT INTO sale_seller_changes(tenant_id,sale_id,from_seller_id,from_seller_name,to_seller_id,to_seller_name,changed_by)
				VALUES ($1,$2,$3,$4,$5,$6,$7)`, actor.TenantID, id, fromID, fromName, sellerID, name, actor.UserID); err != nil {
				return err
			}
		}
		result, err = loadSale(ctx, tx, actor, storeID, id, supervise)
		return err
	})
	return result, err
}
