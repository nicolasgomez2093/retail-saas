package customers

import (
	"context"
	"errors"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"retail-platform/api/internal/modules/auth"
	"retail-platform/api/internal/modules/cash"
	"retail-platform/api/internal/modules/payments"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgtype"
	"github.com/jackc/pgx/v5/pgxpool"
)

var ErrInvalid = errors.New("verificá el nombre, el teléfono, el mail, la dirección, el DNI y la búsqueda de clientes")

var ErrNotFound = errors.New("cliente inexistente en la sucursal")

type Customer struct {
	ID       string `json:"id"`
	Name     string `json:"name"`
	Phone    string `json:"phone"`
	Email    string `json:"email"`
	Address  string `json:"address"`
	Document string `json:"document"`
	// Wholesale customers pay with the wholesale percents of each payment method.
	Wholesale bool `json:"wholesale"`
	// StoreCredit is the balance in favour of the customer (see sales.CustomerCredit).
	StoreCredit string `json:"storeCredit"`
}

// Input creates or edits a customer. Email, Address and Document are optional: on an edit, a field left out
// (null) keeps what the customer already had, so older screens that only send name and phone erase nothing.
type Input struct {
	StoreID  string  `json:"storeId"`
	Name     string  `json:"name"`
	Phone    string  `json:"phone"`
	Email    *string `json:"email"`
	Address  *string `json:"address"`
	Document *string `json:"document"`
	// Wholesale left out keeps what the customer had. Changing it needs pricing:manage or customers:wholesale.
	Wholesale *bool `json:"wholesale"`
}

const columns = `id,name,phone,email,address,document,wholesale,(SELECT coalesce(sum(m.amount),0.00)::text
	FROM customer_credit_movements m WHERE (m.tenant_id,m.customer_id)=(customers.tenant_id,customers.id))`

type details struct {
	name, phone              string
	email, address, document *string
}

func (input Input) clean() (details, bool) {
	d := details{name: strings.TrimSpace(input.Name), phone: strings.TrimSpace(input.Phone)}
	trim := func(value *string) *string {
		if value == nil {
			return nil
		}
		text := strings.Join(strings.Fields(*value), " ")
		return &text
	}
	d.email, d.address, d.document = trim(input.Email), trim(input.Address), trim(input.Document)
	if d.email != nil {
		lower := strings.ToLower(*d.email)
		d.email = &lower
	}
	ok := d.name != "" && validText(d.name, 120) && validText(d.phone, 40) &&
		(d.email == nil || validEmail(*d.email)) && (d.address == nil || validText(*d.address, 200)) &&
		(d.document == nil || validDocument(*d.document))
	return d, ok
}

// validEmail accepts an empty value or a plain address: one @, something on each side and a dot in the domain.
func validEmail(value string) bool {
	if value == "" {
		return true
	}
	local, domain, found := strings.Cut(value, "@")
	return found && validText(value, 254) && local != "" && !strings.ContainsAny(value, " ,;<>") &&
		!strings.Contains(domain, "@") && strings.Contains(strings.Trim(domain, "."), ".")
}

// validDocument accepts an empty value or a DNI/CUIT as people write it: digits, letters, dots, dashes and spaces.
func validDocument(value string) bool {
	if utf8.RuneCountInString(value) > 20 {
		return false
	}
	for _, r := range value {
		if !unicode.IsDigit(r) && !unicode.IsLetter(r) && r != '.' && r != '-' && r != ' ' {
			return false
		}
	}
	return true
}

// requirePricing: marking a customer as wholesale changes what they pay, so it takes the permission of
// prices or the narrower customers:wholesale (the Mostrador role), which does not open prices.
func requirePricing(ctx context.Context, tx pgx.Tx, actor auth.Identity) error {
	allowed, err := payments.CanManagePricing(ctx, tx, actor)
	if err != nil {
		return err
	}
	if !allowed {
		err = tx.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_code=ur.role_code
			JOIN users u ON (u.tenant_id,u.id)=(ur.tenant_id,ur.user_id)
			WHERE ur.tenant_id=$1 AND ur.user_id=$2 AND rp.permission_code='customers:wholesale' AND u.status='active')`,
			actor.TenantID, actor.UserID).Scan(&allowed)
		if err != nil {
			return err
		}
	}
	if !allowed {
		return auth.ErrForbidden
	}
	return nil
}

func orEmpty(value *string) string {
	if value == nil {
		return ""
	}
	return *value
}

func scan(row pgx.Row, customer *Customer) error {
	return row.Scan(&customer.ID, &customer.Name, &customer.Phone, &customer.Email, &customer.Address, &customer.Document, &customer.Wholesale, &customer.StoreCredit)
}

type Balance struct {
	Currency string `json:"currency"`
	Amount   string `json:"amount"`
}

type Summary struct {
	CustomerID   string     `json:"customerId"`
	LastPurchase *time.Time `json:"lastPurchase"`
	Balances     []Balance  `json:"balances"`
}

type Page struct {
	Items     []Customer `json:"items"`
	HasMore   bool       `json:"hasMore"`
	Summaries []Summary  `json:"summaries,omitempty"`
	Timezone  string     `json:"timezone,omitempty"`
}

type Service struct{ cash cash.Service }

func New(db *pgxpool.Pool) Service { return Service{cash: cash.New(db)} }

func (s Service) Create(ctx context.Context, actor auth.Identity, input Input) (Customer, error) {
	d, ok := input.clean()
	if !ok {
		return Customer{}, ErrInvalid
	}
	var customer Customer
	wholesale := input.Wholesale != nil && *input.Wholesale
	err := s.cash.WriteStoreSales(ctx, actor, input.StoreID, func(tx pgx.Tx, _ bool) error {
		if wholesale {
			if err := requirePricing(ctx, tx, actor); err != nil {
				return err
			}
		}
		return scan(tx.QueryRow(ctx, `INSERT INTO customers(tenant_id,store_id,name,phone,email,address,document,created_by,wholesale)
			VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING `+columns,
			actor.TenantID, input.StoreID, d.name, d.phone, orEmpty(d.email), orEmpty(d.address), orEmpty(d.document), actor.UserID, wholesale), &customer)
	})
	return customer, err
}

func (s Service) Update(ctx context.Context, actor auth.Identity, id string, input Input) (Customer, error) {
	d, ok := input.clean()
	var customerID pgtype.UUID
	if customerID.Scan(id) != nil || !customerID.Valid || !ok {
		return Customer{}, ErrInvalid
	}
	var customer Customer
	err := s.cash.WriteStoreSales(ctx, actor, input.StoreID, func(tx pgx.Tx, _ bool) error {
		if input.Wholesale != nil {
			var current bool
			err := tx.QueryRow(ctx, `SELECT wholesale FROM customers WHERE tenant_id=$1 AND store_id=$2 AND id=$3 FOR UPDATE`,
				actor.TenantID, input.StoreID, customerID).Scan(&current)
			if errors.Is(err, pgx.ErrNoRows) {
				return ErrNotFound
			}
			if err != nil {
				return err
			}
			if current != *input.Wholesale {
				if err := requirePricing(ctx, tx, actor); err != nil {
					return err
				}
			}
		}
		err := scan(tx.QueryRow(ctx, `UPDATE customers SET name=$4, phone=$5,
			email=coalesce($6,email), address=coalesce($7,address), document=coalesce($8,document), wholesale=coalesce($9,wholesale)
			WHERE tenant_id=$1 AND store_id=$2 AND id=$3 RETURNING `+columns,
			actor.TenantID, input.StoreID, customerID, d.name, d.phone, d.email, d.address, d.document, input.Wholesale), &customer)
		if errors.Is(err, pgx.ErrNoRows) {
			return ErrNotFound
		}
		return err
	})
	return customer, err
}

func (s Service) List(ctx context.Context, actor auth.Identity, storeID, query string, limit, offset int, includeSummary bool) (Page, error) {
	query = strings.TrimSpace(query)
	if !validText(query, 120) || limit < 1 || limit > 100 || offset < 0 || offset > 100000 {
		return Page{}, ErrInvalid
	}
	var page Page
	err := s.cash.ReadStoreSales(ctx, actor, storeID, func(tx pgx.Tx, supervise bool) error {
		rows, err := tx.Query(ctx, `SELECT `+columns+` FROM customers
			WHERE tenant_id=$1 AND store_id=$2 AND (strpos(lower(name),lower($3)) > 0 OR strpos(phone,$3) > 0
				OR strpos(lower(email),lower($3)) > 0 OR ($4 <> '' AND strpos(regexp_replace(document,'[^0-9]','','g'),$4) > 0))
			ORDER BY lower(name),id LIMIT $5 OFFSET $6`, actor.TenantID, storeID, query, digits(query), limit+1, offset)
		if err != nil {
			return err
		}
		page.Items, err = pgx.CollectRows(rows, pgx.RowToStructByPos[Customer])
		if len(page.Items) > limit {
			page.Items = page.Items[:limit]
			page.HasMore = offset+limit <= 100000
		}
		if err == nil && includeSummary && len(page.Items) > 0 {
			page.Summaries, err = customerSummaries(ctx, tx, actor, storeID, supervise, page.Items)
			if err == nil {
				err = tx.QueryRow(ctx, "SELECT timezone FROM tenants WHERE id=$1", actor.TenantID).Scan(&page.Timezone)
			}
		}
		return err
	})
	return page, err
}

func customerSummaries(ctx context.Context, tx pgx.Tx, actor auth.Identity, storeID string, supervise bool, items []Customer) ([]Summary, error) {
	ids := make([]pgtype.UUID, 0, len(items))
	for _, item := range items {
		var id pgtype.UUID
		if err := id.Scan(item.ID); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	rows, err := tx.Query(ctx, `WITH linked AS (
		SELECT customer_id,sale_id,outstanding_amount AS balance FROM receivables
		WHERE tenant_id=$1 AND store_id=$2 AND customer_id=ANY($5)
		UNION ALL
		SELECT customer_id,sale_id,NULL FROM reservations
		WHERE tenant_id=$1 AND store_id=$2 AND customer_id=ANY($5) AND sale_id IS NOT NULL
	), visible AS (
		SELECT linked.customer_id,s.created_at,s.currency,linked.balance
		FROM linked JOIN sales s ON s.tenant_id=$1 AND s.store_id=$2 AND s.id=linked.sale_id
		JOIN cash_sessions cs ON (cs.tenant_id,cs.id)=(s.tenant_id,s.cash_session_id)
		WHERE $3 OR cs.opened_by=$4
	), last_purchase AS (
		SELECT customer_id,max(created_at) AS bought_at FROM visible GROUP BY customer_id
	), totals AS (
		SELECT customer_id,currency,sum(balance)::text AS amount
		FROM visible WHERE balance>0 GROUP BY customer_id,currency
	), balances AS (
		SELECT customer_id,jsonb_agg(jsonb_build_object('currency',currency,'amount',amount) ORDER BY currency) AS amounts
		FROM totals GROUP BY customer_id
	)
	SELECT c.id::text,p.bought_at,coalesce(b.amounts,'[]'::jsonb)
	FROM customers c
	LEFT JOIN last_purchase p ON p.customer_id=c.id
	LEFT JOIN balances b ON b.customer_id=c.id
	WHERE c.tenant_id=$1 AND c.store_id=$2 AND c.id=ANY($5)`, actor.TenantID, storeID, supervise, actor.UserID, ids)
	if err != nil {
		return nil, err
	}
	return pgx.CollectRows(rows, pgx.RowToStructByPos[Summary])
}

// digits keeps only the digits of a search, so «30.123.456» and «30123456» find the same DNI.
func digits(value string) string {
	return strings.Map(func(r rune) rune {
		if r >= '0' && r <= '9' {
			return r
		}
		return -1
	}, value)
}

func validText(value string, limit int) bool {
	return utf8.RuneCountInString(value) <= limit && strings.IndexFunc(value, unicode.IsControl) == -1
}
