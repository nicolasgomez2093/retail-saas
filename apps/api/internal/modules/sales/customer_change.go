package sales

import (
	"context"
	"errors"

	"retail-platform/api/internal/modules/auth"

	"github.com/jackc/pgx/v5"
)

// ErrFiadoCustomer: a fiado always belongs to a customer, so its sale cannot go back to «Consumidor final».
var ErrFiadoCustomer = errors.New("la venta tiene un fiado: elegí a qué cliente pasa")

// ChangeCustomer sets whom a sale was for, also after its cash session was closed: the customer does not move
// money. An empty customerID leaves it as «Consumidor final». The fiado of the sale moves to the new customer.
func (s Service) ChangeCustomer(ctx context.Context, actor auth.Identity, storeID, id, customerID string) (Sale, error) {
	if !validID(storeID) || !validID(id) || customerID != "" && !validID(customerID) {
		return Sale{}, ErrInvalid
	}
	var result Sale
	err := s.cash.WriteStoreSales(ctx, actor, storeID, func(tx pgx.Tx, supervise bool) error {
		if ok, err := hasPermission(ctx, tx, actor, "sales:edit"); err != nil || !ok {
			if err == nil {
				err = auth.ErrForbidden
			}
			return err
		}
		var fromID *string
		var fromName string
		err := tx.QueryRow(ctx, `SELECT customer_id::text,coalesce(customer_name_snapshot,'') FROM sales
			WHERE tenant_id=$1 AND store_id=$2 AND id=$3 FOR UPDATE`, actor.TenantID, storeID, id).Scan(&fromID, &fromName)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		if err != nil {
			return err
		}
		var credited bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM receivables WHERE tenant_id=$1 AND store_id=$2 AND sale_id=$3 AND exchange_id IS NULL)`,
			actor.TenantID, storeID, id).Scan(&credited); err != nil {
			return err
		}
		if credited && customerID == "" {
			return ErrFiadoCustomer
		}
		var name, document string
		if customerID != "" {
			err = tx.QueryRow(ctx, `SELECT name,coalesce(document,'') FROM customers WHERE tenant_id=$1 AND store_id=$2 AND id=$3`,
				actor.TenantID, storeID, customerID).Scan(&name, &document)
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrCustomerNotFound
			}
			if err != nil {
				return err
			}
		}
		if (fromID == nil) != (customerID == "") || fromID != nil && *fromID != customerID {
			var usedCredit bool
			if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM customer_credit_movements WHERE tenant_id=$1 AND sale_id=$2 AND amount<0 AND exchange_id IS NULL)`,
				actor.TenantID, id).Scan(&usedCredit); err != nil {
				return err
			}
			if usedCredit {
				return ErrCreditSaleCustomer
			}
			var to *string
			if customerID != "" {
				to = &customerID
			}
			if _, err := tx.Exec(ctx, `UPDATE sales SET customer_id=$3,customer_name_snapshot=$4,customer_document_snapshot=$5
				WHERE tenant_id=$1 AND id=$2`, actor.TenantID, id, to, name, document); err != nil {
				return err
			}
			if credited {
				if _, err := tx.Exec(ctx, `UPDATE receivables SET customer_id=$4,customer_name_snapshot=$5
					WHERE tenant_id=$1 AND store_id=$2 AND sale_id=$3 AND exchange_id IS NULL`, actor.TenantID, storeID, id, customerID, name); err != nil {
					return err
				}
			}
			label := func(value string) string {
				if value == "" {
					return "Consumidor final"
				}
				return value
			}
			if _, err := tx.Exec(ctx, `INSERT INTO sale_customer_changes(tenant_id,sale_id,from_customer_id,from_customer_name,to_customer_id,to_customer_name,changed_by)
				VALUES ($1,$2,$3,$4,$5,$6,$7)`, actor.TenantID, id, fromID, label(fromName), to, label(name), actor.UserID); err != nil {
				return err
			}
		}
		result, err = loadSale(ctx, tx, actor, storeID, id, supervise)
		return err
	})
	return result, err
}
