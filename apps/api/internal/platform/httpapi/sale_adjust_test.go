package httpapi

import (
	"bytes"
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"testing"
	"time"

	"retail-platform/api/internal/modules/auth"
	"retail-platform/api/internal/modules/tenancy"
	"retail-platform/api/internal/platform/config"
	"retail-platform/api/migrations"

	"github.com/jackc/pgx/v5/pgxpool"
)

func TestSaleCustomerAndCartAdjustment(t *testing.T) {
	dsn := os.Getenv("TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("configurá TEST_DATABASE_URL para usar PostgreSQL")
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	admin, err := pgxpool.New(ctx, dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer admin.Close()
	schema := "test_sale_adjust_" + strconv.FormatInt(time.Now().UnixNano(), 10)
	execSQL(t, ctx, admin, "CREATE SCHEMA "+schema)
	defer func() {
		cleanup, stop := context.WithTimeout(context.Background(), 5*time.Second)
		defer stop()
		execSQL(t, cleanup, admin, "DROP SCHEMA "+schema+" CASCADE")
	}()
	cfg, err := pgxpool.ParseConfig(dsn)
	if err != nil {
		t.Fatal(err)
	}
	cfg.ConnConfig.RuntimeParams["search_path"] = schema
	db, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	if err := migrations.Apply(ctx, db); err != nil {
		t.Fatal(err)
	}
	const password = "contraseña de prueba"
	const staffPassword = "contraseña equipo de prueba"
	one, err := tenancy.Provision(ctx, db, tenancy.Input{Slug: "tienda-uno", Name: "Tienda Uno", Timezone: "America/Argentina/Buenos_Aires",
		Currency: "ARS", StoreCode: "centro", StoreName: "Centro", OwnerEmail: "uno@example.test", OwnerName: "Uno", Password: password})
	if err != nil {
		t.Fatal(err)
	}
	_, err = tenancy.Provision(ctx, db, tenancy.Input{Slug: "tienda-dos", Name: "Tienda Dos", Timezone: "America/Argentina/Buenos_Aires",
		Currency: "ARS", StoreCode: "centro", StoreName: "Centro", OwnerEmail: "dos@example.test", OwnerName: "Dos", Password: password})
	if err != nil {
		t.Fatal(err)
	}
	service, err := auth.New(db)
	if err != nil {
		t.Fatal(err)
	}
	const origin = "https://retail.example"
	router := New(config.Config{WebOrigin: origin, Secure: true}, db, service)
	raw := func(method, path, body string, cookie *http.Cookie, headers map[string]string) *httptest.ResponseRecorder {
		t.Helper()
		req := httptest.NewRequest(method, path, bytes.NewBufferString(body))
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		if method != "GET" {
			req.Header.Set("Origin", origin)
		}
		for key, value := range headers {
			req.Header.Set(key, value)
		}
		if cookie != nil {
			req.AddCookie(cookie)
		}
		res := httptest.NewRecorder()
		router.ServeHTTP(res, req)
		return res
	}
	request := func(method, path, body string, cookie *http.Cookie, want int, headers ...map[string]string) *httptest.ResponseRecorder {
		t.Helper()
		extra := map[string]string{}
		if len(headers) > 0 {
			extra = headers[0]
		}
		res := raw(method, path, body, cookie, extra)
		if res.Code != want {
			t.Fatalf("%s %s: esperado %d, recibido %d %s", method, path, want, res.Code, res.Body)
		}
		return res
	}
	loginAs := func(commerce, email, password string) *http.Cookie {
		t.Helper()
		body, _ := json.Marshal(map[string]string{"commerce": commerce, "email": email, "password": password})
		return request("POST", "/api/v1/auth/login", string(body), nil, 204).Result().Cookies()[0]
	}
	owner := loginAs("tienda-uno", "uno@example.test", password)
	otherOwner := loginAs("tienda-dos", "dos@example.test", password)
	for _, role := range []string{"STORE_MANAGER", "CASHIER"} {
		body, _ := json.Marshal(map[string]any{"name": role, "email": strings.ToLower(role) + "@example.test", "role": role,
			"password": staffPassword, "storeIds": []string{one.StoreID}})
		request("POST", "/api/v1/users", string(body), owner, 201)
	}
	manager := loginAs("tienda-uno", "store_manager@example.test", staffPassword)
	cashier := loginAs("tienda-uno", "cashier@example.test", staffPassword)
	readID := func(res *httptest.ResponseRecorder) string {
		t.Helper()
		var body struct{ ID string }
		if err := json.Unmarshal(res.Body.Bytes(), &body); err != nil || body.ID == "" {
			t.Fatalf("respuesta sin id: %s", res.Body)
		}
		return body.ID
	}

	location := readID(request("POST", "/api/v1/locations", `{"storeId":"`+one.StoreID+`","code":"SALON","name":"Salón","type":"sales_floor","isSellable":true}`, owner, 201))
	priceList := readID(request("POST", "/api/v1/price-lists", `{"name":"General"}`, owner, 201))
	request("PUT", "/api/v1/stores/"+one.StoreID+"/price-list", `{"listId":"`+priceList+`"}`, owner, 204)
	product, _ := json.Marshal(map[string]any{"product": map[string]string{"name": "Remera"}, "storeId": one.StoreID, "locationId": location,
		"attributes": []map[string]string{{"name": "Talle", "role": "size"}},
		"variants": []map[string]any{
			{"values": []string{"M"}, "sku": "", "barcode": map[string]string{"mode": "internal", "code": ""}, "price": "10000.55", "quantity": 20},
			{"values": []string{"L"}, "sku": "", "barcode": map[string]string{"mode": "internal", "code": ""}, "price": "333.33", "quantity": 20}}})
	var created struct {
		Variants []struct{ Variant struct{ ID, Size string } }
	}
	if err := json.Unmarshal(request("POST", "/api/v1/quick-products", string(product), owner, 201, map[string]string{"Idempotency-Key": "remera"}).Body.Bytes(), &created); err != nil {
		t.Fatal(err)
	}
	medium, large := created.Variants[0].Variant.ID, created.Variants[1].Variant.ID
	if created.Variants[0].Variant.Size != "M" {
		medium, large = large, medium
	}
	register := readID(request("POST", "/api/v1/cash-registers", `{"storeId":"`+one.StoreID+`","code":"CAJA-1","name":"Caja 1"}`, owner, 201))
	session := readID(request("POST", "/api/v1/cash-sessions", `{"storeId":"`+one.StoreID+`","registerId":"`+register+`","openingCash":"0"}`, cashier, 201,
		map[string]string{"Idempotency-Key": "abrir"}))
	customer, _ := json.Marshal(map[string]string{"storeId": one.StoreID, "name": "Ana Pérez", "phone": "11", "document": "30.123.456"})
	customerID := readID(request("POST", "/api/v1/customers", string(customer), cashier, 201))

	discount := ""
	sale := func(actor *http.Cookie, key string, extra string, payments string, want int) *httptest.ResponseRecorder {
		t.Helper()
		body := `{"storeId":"` + one.StoreID + `","cashSessionId":"` + session + `","locationId":"` + location + `",` + extra +
			`"items":[{"variantId":"` + medium + `","quantity":2,"expectedUnitPrice":"10000.55"` + discount + `},` +
			`{"variantId":"` + large + `","quantity":3,"expectedUnitPrice":"333.33"}],"payments":` + payments + `}`
		return request("POST", "/api/v1/sales", body, actor, want, map[string]string{"Idempotency-Key": key})
	}
	type saleBody struct {
		ID, Total         string
		AdjustmentPercent int32
		AdjustmentSource  string
		Customer          *struct{ ID, Name, Document string }
		Items             []struct {
			VariantID, UnitPrice string
			ListUnitPrice        *string
		}
	}
	read := func(res *httptest.ResponseRecorder) saleBody {
		t.Helper()
		var body saleBody
		if err := json.Unmarshal(res.Body.Bytes(), &body); err != nil {
			t.Fatal(err)
		}
		return body
	}

	t.Run("Cliente en una venta pagada", func(t *testing.T) {
		// M: 10000.55 ×2 = 20001.10; L: 333.33 ×3 = 999.99. Total 21001.09.
		res := read(sale(cashier, "con-cliente", `"customerId":"`+customerID+`",`, `[{"method":"debit","amount":"21001.09"}]`, 201))
		if res.Total != "21001.09" || res.Customer == nil || res.Customer.Name != "Ana Pérez" || res.Customer.Document != "30.123.456" || res.AdjustmentPercent != 0 {
			t.Fatalf("venta con cliente: %+v", res)
		}
		mine := request("GET", "/api/v1/sales?store_id="+one.StoreID+"&customer_id="+customerID, "", cashier, 200).Body.String()
		if !strings.Contains(mine, res.ID) {
			t.Fatalf("el historial por cliente no trae su venta: %s", mine)
		}
		request("GET", "/api/v1/sales?store_id="+one.StoreID+"&customer_id=no-es-uuid", "", cashier, 400)
		if byDocument := request("GET", "/api/v1/sales?store_id="+one.StoreID+"&q=30123456", "", cashier, 200).Body.String(); !strings.Contains(byDocument, res.ID) {
			t.Fatalf("el historial no encuentra la venta por DNI: %s", byDocument)
		}
		ticket := request("GET", "/api/v1/sales/"+res.ID+"/ticket?store_id="+one.StoreID, "", cashier, 200).Body.String()
		if !strings.Contains(ticket, `"document":"30.123.456"`) {
			t.Fatalf("el ticket no trae el DNI: %s", ticket)
		}
		sale(cashier, "cliente-invalido", `"customerId":"no-es-uuid",`, `[{"method":"debit","amount":"21001.09"}]`, 400)
	})

	t.Run("Descuento y recargo por medio de pago", func(t *testing.T) {
		request("GET", "/api/v1/settings/payment-adjustments", "", cashier, 200)
		request("PUT", "/api/v1/settings/payment-adjustments", `{"cash":-10,"credit":15}`, cashier, 403)
		request("PUT", "/api/v1/settings/payment-adjustments", `{"cash":-60}`, owner, 400)
		request("PUT", "/api/v1/settings/payment-adjustments", `{"cheque":5}`, owner, 400)
		saved := request("PUT", "/api/v1/settings/payment-adjustments", `{"cash":-10,"credit":15}`, owner, 200).Body.String()
		if !strings.Contains(saved, `"cash":-10`) || !strings.Contains(saved, `"credit":15`) || !strings.Contains(saved, `"debit":0`) {
			t.Fatalf("porcentajes guardados: %s", saved)
		}
		request("PUT", "/api/v1/settings/payment-adjustments", `{}`, otherOwner, 200)
		// Credit +15 %, half up per unit: M 10000.55 → 11500.63 ×2 = 23001.26; L 333.33 → 383.33 ×3 = 1149.99. Total 24151.25.
		credit := read(sale(cashier, "recargo-credito", `"adjustmentPercent":15,"adjustmentSource":"payment",`, `[{"method":"credit","amount":"24151.25"}]`, 201))
		if credit.Total != "24151.25" || credit.AdjustmentPercent != 15 || credit.AdjustmentSource != "payment" {
			t.Fatalf("recargo por crédito: %+v", credit)
		}
		for _, item := range credit.Items {
			if item.ListUnitPrice == nil {
				t.Fatalf("el renglón ajustado no guarda el precio de lista: %+v", item)
			}
		}
		// A percent that is not the configured one, or a mixed payment, is refused.
		sale(cashier, "recargo-falso", `"adjustmentPercent":10,"adjustmentSource":"payment",`, `[{"method":"credit","amount":"20901.07"}]`, 409)
		sale(cashier, "recargo-mixto", `"adjustmentPercent":15,"adjustmentSource":"payment",`,
			`[{"method":"credit","amount":"20000.00"},{"method":"debit","amount":"4151.25"}]`, 409)
		// Cash −10 % set by the commerce: any cashier can apply it. M 10000.55 → 9000.50 ×2 = 18001.00; L 333.33 → 300.00 ×3 = 900.00.
		cash := read(sale(cashier, "descuento-efectivo", `"cashReceived":"20000",`+`"adjustmentPercent":-10,"adjustmentSource":"payment",`, `null`, 201))
		if cash.Total != "18901.00" {
			t.Fatalf("descuento por efectivo: %+v", cash)
		}
	})

	t.Run("Descuento o recargo manual", func(t *testing.T) {
		// A manual discount needs the same permission as line discounts; a manual surcharge does not.
		sale(cashier, "manual-cajero", `"adjustmentPercent":-5,"adjustmentSource":"manual",`, `[{"method":"debit","amount":"19951.02"}]`, 403)
		// Line discount and cart discount together: M 10000.55 −10 % = 9000.50 (discount rounded down), −5 % → 8550.48 ×2 = 17100.96;
		// L 333.33 −5 % → 316.66 ×3 = 949.98. Total 18050.94.
		discount = `,"discountPercent":10`
		manual := read(sale(manager, "manual-encargado", `"adjustmentPercent":-5,"adjustmentSource":"manual",`, `[{"method":"debit","amount":"18050.94"}]`, 201))
		if manual.Total != "18050.94" || manual.AdjustmentSource != "manual" {
			t.Fatalf("descuento manual: %+v", manual)
		}
		discount = ""
		// M 10000.55 → 10200.56 ×2 = 20401.12; L 333.33 → 340.00 ×3 = 1020.00. Total 21421.12.
		sale(cashier, "recargo-manual", `"adjustmentPercent":2,"adjustmentSource":"manual",`, `[{"method":"transfer","amount":"21421.12"}]`, 201)
		for _, bad := range []string{`"adjustmentPercent":-60,"adjustmentSource":"manual",`, `"adjustmentPercent":5,`, `"adjustmentSource":"manual",`, `"adjustmentPercent":5,"adjustmentSource":"otro",`} {
			sale(manager, "invalido-"+strconv.Itoa(len(bad)), bad, `[{"method":"debit","amount":"1"}]`, 400)
		}
	})

	t.Run("Cambio con diferencia a fiado", func(t *testing.T) {
		// A sale of the cheap size with a customer; the customer swaps it for the expensive one and pays part.
		body := `{"storeId":"` + one.StoreID + `","cashSessionId":"` + session + `","locationId":"` + location + `","customerId":"` + customerID + `",` +
			`"items":[{"variantId":"` + large + `","quantity":1,"expectedUnitPrice":"333.33"}],"payments":[{"method":"debit","amount":"333.33"}]}`
		saleID := readID(request("POST", "/api/v1/sales", body, cashier, 201, map[string]string{"Idempotency-Key": "para-cambiar"}))
		operation := func(charge string, key string, want int) *httptest.ResponseRecorder {
			return request("POST", "/api/v1/sales/"+saleID+"/return-operations", `{"storeId":"`+one.StoreID+`","reason":"Cambio de talle",
				"items":[{"variantId":"`+large+`","quantity":1,"locationId":"`+location+`","disposition":"sellable"}],
				"exchange":{"locationId":"`+location+`","items":[{"variantId":"`+medium+`","quantity":1,"expectedUnitPrice":"10000.55"}]},
				"charge":`+charge+`}`, cashier, want, map[string]string{"Idempotency-Key": key})
		}
		// The customer id only makes sense on credit; an unknown customer is refused.
		operation(`{"cashSessionId":"`+session+`","method":"debit","amount":"9667.22","customerId":"`+customerID+`"}`, "cambio-cliente-sin-fiado", 400)
		// Difference 10000.55 − 333.33 = 9667.22: 1000 by debit now, 8667.22 on credit for the customer of the sale.
		res := operation(`{"cashSessionId":"`+session+`","onCredit":true,"payments":[{"method":"debit","amount":"1000"}]}`, "cambio-fiado", 201).Body.String()
		if !strings.Contains(res, `"customerName":"Ana Pérez"`) || !strings.Contains(res, `"amount":"8667.22"`) {
			t.Fatalf("cambio con fiado: %s", res)
		}
		list := request("GET", "/api/v1/receivables?store_id="+one.StoreID+"&status=pending", "", cashier, 200).Body.String()
		if !strings.Contains(list, `"fromExchange":true`) || !strings.Contains(list, `"outstandingAmount":"8667.22"`) {
			t.Fatalf("el fiado del cambio no aparece en los fiados: %s", list)
		}
		// The original sale is still a paid sale: no fiado of its own.
		if sale := request("GET", "/api/v1/sales/"+saleID+"?store_id="+one.StoreID, "", cashier, 200).Body.String(); strings.Contains(sale, `"credit"`) {
			t.Fatalf("la venta original quedó como fiada: %s", sale)
		}
		// The return history shows the exchange with its fiado.
		if history := request("GET", "/api/v1/sales/"+saleID+"/returns?store_id="+one.StoreID, "", cashier, 200).Body.String(); !strings.Contains(history, `"credit":{`) {
			t.Fatalf("el historial del cambio no muestra el fiado: %s", history)
		}
	})

	t.Run("Cambio a fiado sin cliente", func(t *testing.T) {
		body := `{"storeId":"` + one.StoreID + `","cashSessionId":"` + session + `","locationId":"` + location + `",` +
			`"items":[{"variantId":"` + large + `","quantity":1,"expectedUnitPrice":"333.33"}],"payments":[{"method":"debit","amount":"333.33"}]}`
		saleID := readID(request("POST", "/api/v1/sales", body, cashier, 201, map[string]string{"Idempotency-Key": "sin-cliente"}))
		exchange := func(charge, key string, want int) {
			request("POST", "/api/v1/sales/"+saleID+"/return-operations", `{"storeId":"`+one.StoreID+`","reason":"Cambio",
				"items":[{"variantId":"`+large+`","quantity":1,"locationId":"`+location+`","disposition":"sellable"}],
				"exchange":{"locationId":"`+location+`","items":[{"variantId":"`+medium+`","quantity":1,"expectedUnitPrice":"10000.55"}]},
				"charge":`+charge+`}`, cashier, want, map[string]string{"Idempotency-Key": key})
		}
		// No customer on the sale and none chosen: the fiado has nobody to belong to.
		exchange(`{"cashSessionId":"`+session+`","onCredit":true}`, "sin-cliente-1", 400)
		// Choosing one works; a cash down payment smaller than the difference is fine.
		exchange(`{"cashSessionId":"`+session+`","onCredit":true,"customerId":"`+customerID+`","payments":[{"method":"cash","amount":"500","cashReceived":"1000"}]}`, "sin-cliente-2", 201)
	})
}
