package sellers

import (
	"context"
	"encoding/csv"
	"errors"
	"io"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"retail-platform/api/internal/modules/auth"
	"retail-platform/api/internal/platform/csvtext"

	"github.com/jackc/pgx/v5"
)

var (
	ErrPeriod  = errors.New("elegí un período de hasta un año, con la fecha de inicio antes que la de fin")
	ErrSettled = errors.New("ese vendedor ya tiene un pago registrado que se superpone con esas fechas")
	ErrNote    = errors.New("la nota admite hasta 200 caracteres")
)

// Movement is one line of a seller's commission account, at the price shown on the ticket:
//   - sale: what was charged at checkout; the part left on fiado counts when the customer pays it;
//   - credit_payment: a fiado payment of one of their sales (or of an exchange of it);
//   - return: returned goods are deducted, except what only cancelled unpaid fiado;
//   - exchange: goods given in an exchange, minus what was left on fiado.
type Movement struct {
	At         time.Time `json:"at"`
	Kind       string    `json:"kind"`
	SaleID     string    `json:"saleId"`
	SaleNumber string    `json:"saleNumber"`
	StoreCode  string    `json:"storeCode"`
	Amount     string    `json:"amount"`
	// OnCredit is the part of a sale or exchange left on fiado: it counts later, as the customer pays.
	OnCredit string `json:"onCredit"`
	// Products names what was sold, returned or given, with «×N» when more than one unit.
	Products string `json:"products"`
}

type Settlement struct {
	ID         string    `json:"id"`
	SellerID   string    `json:"sellerId"`
	FromDate   string    `json:"fromDate"`
	ToDate     string    `json:"toDate"`
	Base       string    `json:"base"`
	Percent    string    `json:"percent"`
	Commission string    `json:"commission"`
	Note       string    `json:"note"`
	PaidBy     string    `json:"paidBy"`
	PaidAt     time.Time `json:"paidAt"`
}

// Summary is a seller's account for a period. Base is the sum of the movements; Commission is Base × Percent.
type Summary struct {
	SellerID    string       `json:"sellerId"`
	Name        string       `json:"name"`
	Status      string       `json:"status"`
	Percent     string       `json:"percent"`
	OwnPercent  bool         `json:"ownPercent"`
	Sales       string       `json:"sales"`
	Collected   string       `json:"collected"`
	Returns     string       `json:"returns"`
	Exchanges   string       `json:"exchanges"`
	Base        string       `json:"base"`
	Commission  string       `json:"commission"`
	Count       int          `json:"count"`
	Settlements []Settlement `json:"settlements"`
}

type Commissions struct {
	FromDate string    `json:"fromDate"`
	ToDate   string    `json:"toDate"`
	Currency string    `json:"currency"`
	Timezone string    `json:"timezone"`
	Merchant string    `json:"merchant"`
	Items    []Summary `json:"items"`
}

type Detail struct {
	Commissions
	Movements []Movement `json:"movements"`
}

// ledger lists the movements of the tenant's sellers ($4 = one seller or every one) between two local dates.
const ledger = `WITH events AS (
	SELECT s.seller_id, s.created_at AS at, 'sale' AS kind, s.id AS sale_id, s.sale_number, s.store_code_snapshot AS store,
		s.total - COALESCE(r.original_amount,0) AS amount, COALESCE(r.original_amount,0) AS on_credit,
		(SELECT string_agg(i.product_name || CASE WHEN i.quantity>1 THEN ' ×' || i.quantity ELSE '' END, ', ' ORDER BY i.product_name) FROM sale_items i WHERE (i.tenant_id,i.sale_id)=(s.tenant_id,s.id)) AS products
	FROM sales s LEFT JOIN receivables r ON (r.tenant_id,r.store_id,r.sale_id)=(s.tenant_id,s.store_id,s.id) AND r.exchange_id IS NULL
	WHERE s.tenant_id=$1 AND s.seller_id IS NOT NULL
	UNION ALL
	SELECT s.seller_id, p.created_at, 'credit_payment', s.id, s.sale_number, s.store_code_snapshot, p.amount, 0,
		(SELECT string_agg(i.product_name || CASE WHEN i.quantity>1 THEN ' ×' || i.quantity ELSE '' END, ', ' ORDER BY i.product_name) FROM sale_items i WHERE (i.tenant_id,i.sale_id)=(s.tenant_id,s.id))
	FROM receivable_payments p
	JOIN receivables r ON (r.tenant_id,r.store_id,r.id)=(p.tenant_id,p.store_id,p.receivable_id)
	JOIN sales s ON (s.tenant_id,s.store_id,s.id)=(r.tenant_id,r.store_id,r.sale_id)
	WHERE p.tenant_id=$1 AND s.seller_id IS NOT NULL
	UNION ALL
	SELECT s.seller_id, x.created_at, 'return', s.id, s.sale_number, s.store_code_snapshot,
		-(x.reference_amount - COALESCE((SELECT sum(d.amount) FROM sale_return_debt_credits d WHERE (d.tenant_id,d.return_id)=(x.tenant_id,x.id)),0)), 0,
		(SELECT string_agg(DISTINCT COALESCE(xi.product_name,si.product_name), ', ') FROM sale_return_items ri
			LEFT JOIN sale_items si ON (si.tenant_id,si.sale_id,si.variant_id)=(ri.tenant_id,ri.sale_id,ri.original_variant_id)
			LEFT JOIN sale_return_exchange_items xi ON (xi.tenant_id,xi.exchange_id,xi.variant_id)=(ri.tenant_id,ri.source_exchange_id,ri.variant_id)
			WHERE (ri.tenant_id,ri.return_id)=(x.tenant_id,x.id))
	FROM sale_returns x JOIN sales s ON (s.tenant_id,s.store_id,s.id)=(x.tenant_id,x.store_id,x.sale_id)
	WHERE x.tenant_id=$1 AND s.seller_id IS NOT NULL
	UNION ALL
	SELECT s.seller_id, e.created_at, 'exchange', s.id, s.sale_number, s.store_code_snapshot,
		e.total - COALESCE(er.original_amount,0), COALESCE(er.original_amount,0),
		(SELECT string_agg(xi.product_name || CASE WHEN xi.quantity>1 THEN ' ×' || xi.quantity ELSE '' END, ', ' ORDER BY xi.product_name)
			FROM sale_return_exchange_items xi WHERE (xi.tenant_id,xi.exchange_id)=(e.tenant_id,e.id))
	FROM sale_return_exchanges e JOIN sales s ON (s.tenant_id,s.store_id,s.id)=(e.tenant_id,e.store_id,e.sale_id)
	LEFT JOIN receivables er ON (er.tenant_id,er.exchange_id)=(e.tenant_id,e.id)
	WHERE e.tenant_id=$1 AND s.seller_id IS NOT NULL
)
SELECT ev.seller_id::text, ev.at, ev.kind, ev.sale_id::text, ev.sale_number::text, ev.store, ev.amount::text, ev.on_credit::text, COALESCE(ev.products,'')
FROM events ev JOIN tenants t ON t.id=$1
WHERE (ev.at AT TIME ZONE t.timezone)::date BETWEEN $2::date AND $3::date AND ($4='' OR ev.seller_id=NULLIF($4,'')::uuid)
ORDER BY ev.at, ev.sale_number`

func period(fromDate, toDate string) error {
	from, fromErr := time.Parse(time.DateOnly, fromDate)
	to, toErr := time.Parse(time.DateOnly, toDate)
	if fromErr != nil || toErr != nil || from.Format(time.DateOnly) != fromDate || to.Format(time.DateOnly) != toDate ||
		to.Before(from) || to.Sub(from) > 366*24*time.Hour {
		return ErrPeriod
	}
	return nil
}

// read runs inside a transaction of someone who manages the commerce.
func (s Service) read(ctx context.Context, actor auth.Identity, work func(pgx.Tx) error) error {
	return pgx.BeginTxFunc(ctx, s.db, pgx.TxOptions{AccessMode: pgx.ReadOnly}, func(tx pgx.Tx) error {
		_, manage, err := access(ctx, tx, actor)
		if err != nil {
			return err
		}
		if !manage {
			return auth.ErrForbidden
		}
		return work(tx)
	})
}

func commissions(ctx context.Context, tx pgx.Tx, actor auth.Identity, fromDate, toDate, sellerID string) (Commissions, []Movement, error) {
	result := Commissions{FromDate: fromDate, ToDate: toDate}
	if err := tx.QueryRow(ctx, `SELECT currency_code,timezone,name FROM tenants WHERE id=$1`, actor.TenantID).
		Scan(&result.Currency, &result.Timezone, &result.Merchant); err != nil {
		return result, nil, err
	}
	// Totals per seller are summed in SQL so money never goes through floating point.
	rows, err := tx.Query(ctx, `WITH m AS (`+ledger+`)
		SELECT v.id::text, v.name, v.status, COALESCE(v.commission_percent,t.seller_commission_percent)::text, v.commission_percent IS NOT NULL,
			round(COALESCE(sum(m.amount::numeric) FILTER (WHERE m.kind='sale'),0),2)::text,
			round(COALESCE(sum(m.amount::numeric) FILTER (WHERE m.kind='credit_payment'),0),2)::text,
			round(COALESCE(sum(m.amount::numeric) FILTER (WHERE m.kind='return'),0),2)::text,
			round(COALESCE(sum(m.amount::numeric) FILTER (WHERE m.kind='exchange'),0),2)::text,
			round(COALESCE(sum(m.amount::numeric),0),2)::text,
			round(COALESCE(sum(m.amount::numeric),0) * COALESCE(v.commission_percent,t.seller_commission_percent) / 100, 2)::text,
			count(m.kind)::int
		FROM sellers v JOIN tenants t ON t.id=v.tenant_id
		LEFT JOIN m ON m.seller_id=v.id::text
		WHERE v.tenant_id=$1 AND ($4='' OR v.id=NULLIF($4,'')::uuid)
		GROUP BY v.id, v.name, v.status, v.commission_percent, t.seller_commission_percent
		HAVING v.status='active' OR count(m.kind) > 0 OR $4<>''
		ORDER BY v.status='inactive', lower(v.name)`, actor.TenantID, fromDate, toDate, sellerID)
	if err != nil {
		return result, nil, err
	}
	result.Items, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (Summary, error) {
		var item Summary
		err := row.Scan(&item.SellerID, &item.Name, &item.Status, &item.Percent, &item.OwnPercent, &item.Sales, &item.Collected,
			&item.Returns, &item.Exchanges, &item.Base, &item.Commission, &item.Count)
		item.Settlements = []Settlement{}
		return item, err
	})
	if err != nil {
		return result, nil, err
	}
	if sellerID != "" && len(result.Items) == 0 {
		return result, nil, ErrNotFound
	}
	// Payments that touch the period, so the screen can say whether it was paid.
	rows, err = tx.Query(ctx, settlementSelect+` WHERE tenant_id=$1 AND from_date<=$3::date AND to_date>=$2::date AND ($4='' OR seller_id=NULLIF($4,'')::uuid)
		ORDER BY from_date`, actor.TenantID, fromDate, toDate, sellerID)
	if err != nil {
		return result, nil, err
	}
	settled, err := pgx.CollectRows(rows, pgx.RowToStructByPos[Settlement])
	if err != nil {
		return result, nil, err
	}
	for i := range result.Items {
		for _, settlement := range settled {
			if settlement.SellerID == result.Items[i].SellerID {
				result.Items[i].Settlements = append(result.Items[i].Settlements, settlement)
			}
		}
	}
	if sellerID == "" {
		return result, nil, nil
	}
	rows, err = tx.Query(ctx, ledger, actor.TenantID, fromDate, toDate, sellerID)
	if err != nil {
		return result, nil, err
	}
	movements, err := pgx.CollectRows(rows, func(row pgx.CollectableRow) (Movement, error) {
		var item Movement
		var seller string
		err := row.Scan(&seller, &item.At, &item.Kind, &item.SaleID, &item.SaleNumber, &item.StoreCode, &item.Amount, &item.OnCredit, &item.Products)
		item.At = item.At.UTC()
		return item, err
	})
	return result, movements, err
}

const settlementSelect = `SELECT id::text,seller_id::text,from_date::text,to_date::text,base_amount::text,commission_percent::text,
	commission::text,note,paid_by::text,paid_at FROM seller_settlements`

// Commissions lists every seller's account for a period. Requires users:manage_tenant.
func (s Service) Commissions(ctx context.Context, actor auth.Identity, fromDate, toDate string) (Commissions, error) {
	if err := period(fromDate, toDate); err != nil {
		return Commissions{}, err
	}
	var result Commissions
	err := s.read(ctx, actor, func(tx pgx.Tx) error {
		var err error
		result, _, err = commissions(ctx, tx, actor, fromDate, toDate, "")
		return err
	})
	return result, err
}

// SellerCommissions is one seller's account with each movement, for the summary sent to the seller.
func (s Service) SellerCommissions(ctx context.Context, actor auth.Identity, sellerID, fromDate, toDate string) (Detail, error) {
	if !validID(sellerID) {
		return Detail{}, ErrNotFound
	}
	if err := period(fromDate, toDate); err != nil {
		return Detail{}, err
	}
	var result Detail
	err := s.read(ctx, actor, func(tx pgx.Tx) error {
		var err error
		result.Commissions, result.Movements, err = commissions(ctx, tx, actor, fromDate, toDate, sellerID)
		return err
	})
	return result, err
}

// Settle records that the seller's commission for the period was paid, frozen as computed now.
func (s Service) Settle(ctx context.Context, actor auth.Identity, sellerID, fromDate, toDate, note string) (Settlement, error) {
	if !validID(sellerID) {
		return Settlement{}, ErrNotFound
	}
	if err := period(fromDate, toDate); err != nil {
		return Settlement{}, err
	}
	note = strings.Join(strings.Fields(note), " ")
	if utf8.RuneCountInString(note) > 200 || strings.IndexFunc(note, unicode.IsControl) >= 0 {
		return Settlement{}, ErrNote
	}
	var result Settlement
	err := s.managed(ctx, actor, func(tx pgx.Tx) error {
		// One payment at a time per seller, so two people can't pay the same days twice.
		if err := tx.QueryRow(ctx, `SELECT id::text FROM sellers WHERE tenant_id=$1 AND id=$2 FOR UPDATE`, actor.TenantID, sellerID).Scan(new(string)); errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		} else if err != nil {
			return err
		}
		var overlap bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM seller_settlements WHERE tenant_id=$1 AND seller_id=$2
			AND from_date<=$4::date AND to_date>=$3::date)`, actor.TenantID, sellerID, fromDate, toDate).Scan(&overlap); err != nil {
			return err
		}
		if overlap {
			return ErrSettled
		}
		account, _, err := commissions(ctx, tx, actor, fromDate, toDate, sellerID)
		if err != nil {
			return err
		}
		item := account.Items[0]
		return tx.QueryRow(ctx, `INSERT INTO seller_settlements(tenant_id,seller_id,from_date,to_date,base_amount,commission_percent,commission,note,paid_by)
			VALUES ($1,$2,$3,$4,$5::text::numeric,$6::text::numeric,$7::text::numeric,$8,$9)
			RETURNING id::text,seller_id::text,from_date::text,to_date::text,base_amount::text,commission_percent::text,commission::text,note,paid_by::text,paid_at`,
			actor.TenantID, sellerID, fromDate, toDate, item.Base, item.Percent, item.Commission, note, actor.UserID).
			Scan(&result.ID, &result.SellerID, &result.FromDate, &result.ToDate, &result.Base, &result.Percent, &result.Commission,
				&result.Note, &result.PaidBy, &result.PaidAt)
	})
	result.PaidAt = result.PaidAt.UTC()
	return result, err
}

// Unsettle removes a payment registered by mistake.
func (s Service) Unsettle(ctx context.Context, actor auth.Identity, sellerID, settlementID string) error {
	if !validID(sellerID) || !validID(settlementID) {
		return ErrNotFound
	}
	return s.managed(ctx, actor, func(tx pgx.Tx) error {
		tag, err := tx.Exec(ctx, `DELETE FROM seller_settlements WHERE tenant_id=$1 AND seller_id=$2 AND id=$3`, actor.TenantID, sellerID, settlementID)
		if err == nil && tag.RowsAffected() == 0 {
			return ErrNotFound
		}
		return err
	})
}

var kindLabels = map[string]string{"sale": "Venta", "credit_payment": "Cobro de fiado", "return": "Devolución", "exchange": "Cambio"}

// ExportSellerCSV writes the seller's summary: one row per movement and the totals at the end.
func (s Service) ExportSellerCSV(ctx context.Context, actor auth.Identity, sellerID, fromDate, toDate string, output io.Writer) error {
	detail, err := s.SellerCommissions(ctx, actor, sellerID, fromDate, toDate)
	if err != nil {
		return err
	}
	location, err := time.LoadLocation(detail.Timezone)
	if err != nil {
		return err
	}
	if _, err := io.WriteString(output, "\ufeff"); err != nil {
		return err
	}
	item := detail.Items[0]
	writer := csv.NewWriter(output)
	_ = writer.Write([]string{"vendedor", "fecha", "movimiento", "venta", "sucursal", "importe", "fiado_pendiente"})
	for _, movement := range detail.Movements {
		_ = writer.Write([]string{csvtext.Escape(item.Name), movement.At.In(location).Format("2006-01-02 15:04"), kindLabels[movement.Kind],
			movement.SaleNumber, csvtext.Escape(movement.StoreCode), movement.Amount, movement.OnCredit})
	}
	_ = writer.Write([]string{})
	_ = writer.Write([]string{csvtext.Escape(item.Name), detail.FromDate + " a " + detail.ToDate, "Total comisionable", "", "", item.Base, ""})
	_ = writer.Write([]string{csvtext.Escape(item.Name), detail.FromDate + " a " + detail.ToDate, "Comisión " + item.Percent + " %", "", "", item.Commission, ""})
	writer.Flush()
	return writer.Error()
}

// Settlements lists every payment made to a seller, newest period first.
func (s Service) Settlements(ctx context.Context, actor auth.Identity, sellerID string) ([]Settlement, error) {
	if !validID(sellerID) {
		return nil, ErrNotFound
	}
	var result []Settlement
	err := s.read(ctx, actor, func(tx pgx.Tx) error {
		var exists bool
		if err := tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM sellers WHERE tenant_id=$1 AND id=$2)`, actor.TenantID, sellerID).Scan(&exists); err != nil {
			return err
		}
		if !exists {
			return ErrNotFound
		}
		rows, err := tx.Query(ctx, settlementSelect+` WHERE tenant_id=$1 AND seller_id=$2 ORDER BY from_date DESC, paid_at DESC LIMIT 500`, actor.TenantID, sellerID)
		if err != nil {
			return err
		}
		result, err = pgx.CollectRows(rows, func(row pgx.CollectableRow) (Settlement, error) {
			item, err := pgx.RowToStructByPos[Settlement](row)
			item.PaidAt = item.PaidAt.UTC()
			return item, err
		})
		return err
	})
	return result, err
}
