package sales

import (
	"context"
	"strconv"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"retail-platform/api/internal/modules/auth"

	"github.com/jackc/pgx/v5"
)

// BestSellerVariant is one size and color of a best-selling product: what customers kept in the period
// (sold plus exchange replacements, minus returns) and what is left to sell in the store today.
type BestSellerVariant struct {
	VariantID     string `json:"variantId"`
	SKU           string `json:"sku"`
	Size          string `json:"size"`
	Color         string `json:"color"`
	UnitsSold     int64  `json:"unitsSold"`
	ReturnedUnits int64  `json:"returnedUnits"`
	NetUnits      int64  `json:"netUnits"`
	NetSales      string `json:"netSales"`
	Available     int64  `json:"available"`
}

type BestSellerProduct struct {
	Currency  string              `json:"currency"`
	ProductID string              `json:"productId"`
	Product   string              `json:"product"`
	NetUnits  int64               `json:"netUnits"`
	NetSales  string              `json:"netSales"`
	Available int64               `json:"available"`
	Variants  []BestSellerVariant `json:"variants"`
}

// BestSellerAttribute adds up a size or a color across every product.
type BestSellerAttribute struct {
	Value    string `json:"value"`
	NetUnits int64  `json:"netUnits"`
}

type BestSellers struct {
	Timezone string                `json:"timezone"`
	Products []BestSellerProduct   `json:"products"`
	Sizes    []BestSellerAttribute `json:"sizes"`
	Colors   []BestSellerAttribute `json:"colors"`
}

// bestSellersLimit is how many products the ranking shows.
const bestSellersLimit = 30

// BestSellers ranks the products of a store by units kept in a period and opens each one by size and color,
// with the current stock next to it, so it is clear what to buy again and in which size.
func (s Service) BestSellers(ctx context.Context, actor auth.Identity, storeID, fromDate, toDate, query string) (BestSellers, error) {
	query = strings.TrimSpace(query)
	if !validID(storeID) || !utf8.ValidString(query) || utf8.RuneCountInString(query) > 120 || strings.IndexFunc(query, unicode.IsControl) >= 0 {
		return BestSellers{}, ErrReportInvalid
	}
	for _, day := range []string{fromDate, toDate} {
		parsed, err := time.Parse(time.DateOnly, day)
		if err != nil || parsed.Format(time.DateOnly) != day {
			return BestSellers{}, ErrReportInvalid
		}
	}
	if fromDate > toDate {
		return BestSellers{}, ErrReportInvalid
	}
	result := BestSellers{Products: []BestSellerProduct{}, Sizes: []BestSellerAttribute{}, Colors: []BestSellerAttribute{}}
	err := s.cash.ReadStoreSales(ctx, actor, storeID, func(tx pgx.Tx, supervise bool) error {
		if err := tx.QueryRow(ctx, `SELECT t.timezone FROM stores st JOIN tenants t ON t.id=st.tenant_id
			WHERE st.tenant_id=$1 AND st.id=$2`, actor.TenantID, storeID).Scan(&result.Timezone); err != nil {
			return err
		}
		args := []any{actor.TenantID, storeID, supervise, actor.UserID, nil, nil, fromDate, toDate, result.Timezone, query, ""}
		rows, err := tx.Query(ctx, commercialLines+`, per_variant AS (
			SELECT currency,variant_id,
				COALESCE(sum(units) FILTER (WHERE kind<>'return'),0) AS sold,
				COALESCE(-sum(units) FILTER (WHERE kind='return'),0) AS returned,
				sum(units) AS net,sum(amount) AS amount
			FROM scoped GROUP BY currency,variant_id
		), stock AS (
			SELECT b.variant_id,sum(b.quantity_on_hand-b.quantity_reserved) AS available
			FROM stock_balances b JOIN stock_locations l ON (l.tenant_id,l.id)=(b.tenant_id,b.location_id)
			WHERE b.tenant_id=$1 AND l.store_id=$2 GROUP BY b.variant_id
		), ranked AS (
			SELECT pv.currency,v.product_id,sum(pv.net) AS net,sum(pv.amount) AS amount
			FROM per_variant pv JOIN product_variants v ON (v.tenant_id,v.id)=($1,pv.variant_id)
			GROUP BY pv.currency,v.product_id HAVING sum(pv.net)>0
			ORDER BY sum(pv.net) DESC,sum(pv.amount) DESC,v.product_id LIMIT `+strconv.Itoa(bestSellersLimit)+`
		)
		SELECT r.currency,p.id::text,p.name,r.net,r.amount::text,
			v.id::text,v.sku,v.size,v.color,COALESCE(pv.sold,0),COALESCE(pv.returned,0),COALESCE(pv.net,0),
			COALESCE(pv.amount,0.00)::text,COALESCE(st.available,0)
		FROM ranked r JOIN products p ON (p.tenant_id,p.id)=($1,r.product_id)
		JOIN product_variants v ON (v.tenant_id,v.product_id)=(p.tenant_id,p.id)
		LEFT JOIN per_variant pv ON pv.variant_id=v.id AND pv.currency=r.currency
		LEFT JOIN stock st ON st.variant_id=v.id
		WHERE v.status='active' OR pv.variant_id IS NOT NULL
		ORDER BY r.net DESC,r.amount DESC,p.id,COALESCE(pv.net,0) DESC,v.size,v.color,v.id`, args...)
		if err != nil {
			return err
		}
		defer rows.Close()
		for rows.Next() {
			var product BestSellerProduct
			var variant BestSellerVariant
			if err := rows.Scan(&product.Currency, &product.ProductID, &product.Product, &product.NetUnits, &product.NetSales,
				&variant.VariantID, &variant.SKU, &variant.Size, &variant.Color, &variant.UnitsSold, &variant.ReturnedUnits,
				&variant.NetUnits, &variant.NetSales, &variant.Available); err != nil {
				return err
			}
			last := len(result.Products) - 1
			if last < 0 || result.Products[last].ProductID != product.ProductID || result.Products[last].Currency != product.Currency {
				product.Variants = []BestSellerVariant{}
				result.Products = append(result.Products, product)
				last++
			}
			result.Products[last].Variants = append(result.Products[last].Variants, variant)
			result.Products[last].Available += max(variant.Available, 0)
		}
		if err := rows.Err(); err != nil {
			return err
		}
		for _, attribute := range []struct {
			column string
			target *[]BestSellerAttribute
		}{{"size", &result.Sizes}, {"color", &result.Colors}} {
			rows, err := tx.Query(ctx, commercialLines+`
			SELECT v.`+attribute.column+`,sum(l.units)
			FROM scoped l JOIN product_variants v ON (v.tenant_id,v.id)=($1,l.variant_id)
			GROUP BY v.`+attribute.column+` HAVING sum(l.units)>0
			ORDER BY sum(l.units) DESC,v.`+attribute.column+` LIMIT 20`, args...)
			if err != nil {
				return err
			}
			values, err := pgx.CollectRows(rows, pgx.RowToStructByPos[BestSellerAttribute])
			if err != nil {
				return err
			}
			*attribute.target = values
		}
		return nil
	})
	return result, err
}
