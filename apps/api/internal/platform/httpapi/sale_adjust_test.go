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
			{"values": []string{"M"}, "sku": "", "barcode": map[string]string{"mode": "internal", "code": ""}, "price": "10000.55", "quantity": 40},
			{"values": []string{"L"}, "sku": "", "barcode": map[string]string{"mode": "internal", "code": ""}, "price": "333.33", "quantity": 40}}})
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

	t.Run("Mayoristas", func(t *testing.T) {
		// Only who manages prices sets the wholesale discount and minimum, and marks a customer as wholesale by hand.
		request("GET", "/api/v1/settings/wholesale", "", cashier, 200)
		request("PUT", "/api/v1/settings/wholesale", `{"cashPercent":-20,"minUnits":6}`, cashier, 403)
		request("PUT", "/api/v1/settings/wholesale", `{"cashPercent":-60,"minUnits":6}`, owner, 400)
		request("PUT", "/api/v1/settings/wholesale", `{"cashPercent":10,"minUnits":6}`, owner, 400)
		request("PUT", "/api/v1/settings/wholesale", `{"cashPercent":-20,"minUnits":-1}`, owner, 400)
		if saved := request("PUT", "/api/v1/settings/wholesale", `{"cashPercent":-20,"minUnits":6}`, owner, 200).Body.String(); saved != `{"cashPercent":-20,"minUnits":6}` {
			t.Fatalf("ajuste mayorista: %s", saved)
		}
		if general := request("GET", "/api/v1/settings/payment-adjustments", "", cashier, 200).Body.String(); !strings.Contains(general, `"cash":-10`) {
			t.Fatalf("la tabla general cambió: %s", general)
		}
		body, _ := json.Marshal(map[string]any{"storeId": one.StoreID, "name": "Mayorista SA", "phone": "22", "wholesale": true})
		request("POST", "/api/v1/customers", string(body), cashier, 403)
		wholesaleID := readID(request("POST", "/api/v1/customers", string(body), owner, 201))
		edit, _ := json.Marshal(map[string]any{"storeId": one.StoreID, "name": "Ana Pérez", "phone": "11", "wholesale": true})
		request("PATCH", "/api/v1/customers/"+customerID, string(edit), cashier, 403)
		// Editing a wholesale customer without touching the mark is fine for a cashier.
		same, _ := json.Marshal(map[string]any{"storeId": one.StoreID, "name": "Mayorista SA", "phone": "23", "wholesale": true})
		if res := request("PATCH", "/api/v1/customers/"+wholesaleID, string(same), cashier, 200).Body.String(); !strings.Contains(res, `"wholesale":true`) {
			t.Fatalf("cliente mayorista: %s", res)
		}
		// Cash −20 % for wholesale: M 10000.55 → 8000.44 ×2 = 16000.88; L 333.33 → 266.66 ×3 = 799.98. Total 16800.86.
		withCustomer := `"customerId":"` + wholesaleID + `","cashReceived":"20000",`
		sale(cashier, "mayorista-general", withCustomer+`"adjustmentPercent":-10,"adjustmentSource":"payment",`, `null`, 409)
		if wholesale := read(sale(cashier, "mayorista-efectivo", withCustomer+`"adjustmentPercent":-20,"adjustmentSource":"payment",`, `null`, 201)); wholesale.Total != "16800.86" {
			t.Fatalf("descuento mayorista: %+v", wholesale)
		}
		// With another method there is no wholesale percent: the general one applies (credit +15 %).
		sale(cashier, "mayorista-credito", `"customerId":"`+wholesaleID+`","adjustmentPercent":15,"adjustmentSource":"payment",`, `[{"method":"credit","amount":"24151.25"}]`, 201)
		// A new customer buying 5 units, under the minimum of 6: general percent, and cannot be marked.
		newcomer, _ := json.Marshal(map[string]any{"storeId": one.StoreID, "name": "Compra grande", "phone": "33"})
		newID := readID(request("POST", "/api/v1/customers", string(newcomer), cashier, 201))
		withNew := `"customerId":"` + newID + `","cashReceived":"20000",`
		sale(cashier, "chico-mayorista", withNew+`"adjustmentPercent":-20,"adjustmentSource":"payment",`, `null`, 409)
		sale(cashier, "chico-marcar", withNew+`"adjustmentPercent":-10,"adjustmentSource":"payment","markWholesale":true,`, `null`, 409)
		sale(cashier, "sin-cliente-marcar", `"cashReceived":"20000","adjustmentPercent":-10,"adjustmentSource":"payment","markWholesale":true,`, `null`, 400)
		// At 5 units the sale reaches the minimum: any seller applies the wholesale discount and marks the customer.
		request("PUT", "/api/v1/settings/wholesale", `{"cashPercent":-20,"minUnits":5}`, owner, 200)
		sale(cashier, "grande-sin-cliente", `"cashReceived":"20000","adjustmentPercent":-20,"adjustmentSource":"payment",`, `null`, 201)
		sale(cashier, "grande-marcar", withNew+`"adjustmentPercent":-20,"adjustmentSource":"payment","markWholesale":true,`, `null`, 201)
		if list := request("GET", "/api/v1/customers?store_id="+one.StoreID+"&q=Compra+grande&offset=0", "", cashier, 200).Body.String(); !strings.Contains(list, `"wholesale":true`) {
			t.Fatalf("el cliente no quedó mayorista: %s", list)
		}
		// A customer who is not wholesale, under the minimum, keeps the general percent.
		request("PUT", "/api/v1/settings/wholesale", `{"cashPercent":-20,"minUnits":0}`, owner, 200)
		sale(cashier, "minorista-con-mayorista", `"customerId":"`+customerID+`","cashReceived":"20000","adjustmentPercent":-20,"adjustmentSource":"payment",`, `null`, 409)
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

	t.Run("Cambio directo y ajuste por prenda", func(t *testing.T) {
		// Sold with 30 % off: 10000.55 → 7000.39. Today the same garment lists at 10000.55.
		body := `{"storeId":"` + one.StoreID + `","cashSessionId":"` + session + `","locationId":"` + location + `",` +
			`"items":[{"variantId":"` + medium + `","quantity":1,"expectedUnitPrice":"10000.55","discountPercent":30}],"payments":[{"method":"debit","amount":"7000.39"}]}`
		saleID := readID(request("POST", "/api/v1/sales", body, manager, 201, map[string]string{"Idempotency-Key": "con-descuento-para-cambio"}))
		back := `"items":[{"variantId":"` + medium + `","quantity":1,"locationId":"` + location + `","disposition":"sellable"}]`
		exchange := func(extra, item string) string {
			return `{"storeId":"` + one.StoreID + `","reason":"Cambio de talle",` + back + `,"exchange":{"locationId":"` + location + `"` + extra +
				`,"items":[{"variantId":"` + medium + `","quantity":1,"expectedUnitPrice":"10000.55"` + item + `}]}`
		}
		preview := func(actor *http.Cookie, extra, item string, want int) ReturnPreviewResult {
			var out ReturnPreviewResult
			res := request("POST", "/api/v1/sales/"+saleID+"/return-operations/preview", exchange(extra, item)+`}`, actor, want)
			if want == 200 {
				if err := json.Unmarshal(res.Body.Bytes(), &out); err != nil {
					t.Fatal(err)
				}
			}
			return out
		}
		// Without adjustment the customer would pay the 3000.16 of the discount again.
		if got := preview(manager, "", "", 200); got.Charge != "3000.16" {
			t.Fatalf("sin ajuste: %+v", got)
		}
		// Direct: the replacement takes the value of what comes back.
		if got := preview(manager, `,"direct":true`, "", 200); got.Charge != "0.00" || got.Refund != "0.00" || got.ReplacementTotal != "7000.39" {
			t.Fatalf("cambio directo: %+v", got)
		}
		// The same 30 % on the replacement leaves no difference either.
		if got := preview(manager, "", `,"discountPercent":30`, 200); got.Charge != "0.00" || got.ReplacementTotal != "7000.39" {
			t.Fatalf("descuento en la prenda: %+v", got)
		}
		// A surcharge needs no permission: 10000.55 + 10 % = 11000.60 (rounded as in the cart).
		if got := preview(cashier, "", `,"discountPercent":-10`, 200); got.ReplacementTotal != "11000.60" {
			t.Fatalf("recargo en la prenda: %+v", got)
		}
		// Lowering the price needs the discount permission; direct does not mix with an adjustment.
		preview(cashier, "", `,"discountPercent":30`, 403)
		preview(cashier, `,"direct":true`, "", 403)
		preview(manager, `,"direct":true`, `,"discountPercent":10`, 400)
		preview(manager, "", `,"discountPercent":81`, 400)
		// Saved: no charge, no cash, the replacement kept at the price paid.
		res := request("POST", "/api/v1/sales/"+saleID+"/return-operations", exchange(`,"direct":true`, "")+`}`, manager, 201,
			map[string]string{"Idempotency-Key": "cambio-directo"}).Body.String()
		if !strings.Contains(res, `"unitPrice":"7000.39"`) || !strings.Contains(res, `"total":"7000.39"`) || strings.Contains(res, `"charge":{`) {
			t.Fatalf("cambio directo guardado: %s", res)
		}
	})

	t.Run("Reserva que se lleva otra prenda", func(t *testing.T) {
		reserved := func() (held int32) {
			if err := db.QueryRow(ctx, "SELECT quantity_reserved FROM stock_balances WHERE location_id=$1 AND variant_id=$2", location, large).Scan(&held); err != nil {
				t.Fatal(err)
			}
			return held
		}
		before := reserved()
		reservation := readID(request("POST", "/api/v1/reservations", `{"storeId":"`+one.StoreID+`","locationId":"`+location+`","customerId":"`+customerID+`",
			"items":[{"variantId":"`+large+`","quantity":1}]}`, cashier, 201, map[string]string{"Idempotency-Key": "reserva-otra-prenda"}))
		request("POST", "/api/v1/reservations/"+reservation+"/deposit", `{"storeId":"`+one.StoreID+`","cashSessionId":"`+session+`","method":"cash","amount":"100"}`,
			cashier, 201, map[string]string{"Idempotency-Key": "sena-otra-prenda"})
		if reserved() != before+1 {
			t.Fatal("la reserva no apartó la prenda")
		}
		// The customer takes the other size instead, with 10 % off: 10000.55 → 9000.50, minus the 100 of the deposit.
		res := request("POST", "/api/v1/sales", `{"storeId":"`+one.StoreID+`","cashSessionId":"`+session+`","locationId":"`+location+`",
			"reservationId":"`+reservation+`","expectedDeposit":"100.00",
			"items":[{"variantId":"`+medium+`","quantity":1,"expectedUnitPrice":"10000.55","discountPercent":10}],
			"payments":[{"method":"debit","amount":"8900.50"}]}`, manager, 201, map[string]string{"Idempotency-Key": "entrega-otra-prenda"}).Body.String()
		if !strings.Contains(res, `"total":"9000.50"`) || !strings.Contains(res, "Ana Pérez") {
			t.Fatalf("entrega con otra prenda (con el cliente de la reserva): %s", res)
		}
		if reserved() != before {
			t.Fatal("la prenda reservada sigue apartada después de entregar la reserva")
		}
		var status string
		if err := db.QueryRow(ctx, "SELECT status FROM reservations WHERE id=$1", reservation).Scan(&status); err != nil || status != "FULFILLED" {
			t.Fatalf("la reserva quedó %s (%v)", status, err)
		}
	})

	t.Run("Cambiar el cliente de una venta", func(t *testing.T) {
		other, _ := json.Marshal(map[string]string{"storeId": one.StoreID, "name": "Bruno Díaz", "phone": "22", "document": "20.111.222"})
		otherID := readID(request("POST", "/api/v1/customers", string(other), cashier, 201))
		sell := func(key, extra, payments string) string {
			return readID(request("POST", "/api/v1/sales", `{"storeId":"`+one.StoreID+`","cashSessionId":"`+session+`","locationId":"`+location+`",`+extra+
				`"items":[{"variantId":"`+large+`","quantity":1,"expectedUnitPrice":"333.33"}],"payments":`+payments+`}`, cashier, 201, map[string]string{"Idempotency-Key": key}))
		}
		change := func(saleID, customer string, actor *http.Cookie, want int) string {
			return request("PUT", "/api/v1/sales/"+saleID+"/customer", `{"storeId":"`+one.StoreID+`","customerId":"`+customer+`"}`, actor, want).Body.String()
		}
		paid := sell("cliente-a-cambiar", "", `[{"method":"debit","amount":"333.33"}]`)
		change(paid, otherID, cashier, 403)
		change(paid, otherID, manager, 403)
		if got := change(paid, otherID, owner, 200); !strings.Contains(got, "Bruno Díaz") {
			t.Fatalf("no quedó el cliente nuevo: %s", got)
		}
		if got := change(paid, "", owner, 200); strings.Contains(got, "Bruno Díaz") {
			t.Fatalf("no volvió a consumidor final: %s", got)
		}
		// A fiado moves with the sale and cannot be left without customer.
		fiado := sell("fiado-a-cambiar", `"onCredit":true,"customerId":"`+customerID+`",`, `[]`)
		change(fiado, "", owner, 422)
		change(fiado, otherID, owner, 200)
		var owes string
		if err := db.QueryRow(ctx, "SELECT customer_name_snapshot FROM receivables WHERE sale_id=$1", fiado).Scan(&owes); err != nil || owes != "Bruno Díaz" {
			t.Fatalf("el fiado quedó a nombre de %q (%v)", owes, err)
		}
		var logged int
		if err := db.QueryRow(ctx, "SELECT count(*) FROM sale_customer_changes WHERE sale_id IN ($1,$2)", paid, fiado).Scan(&logged); err != nil || logged != 3 {
			t.Fatalf("cambios registrados: %d (%v)", logged, err)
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

	// Last: once the commerce has sellers, every sale must name one.
	t.Run("Vendedores", func(t *testing.T) {
		if list := request("GET", "/api/v1/sellers", "", cashier, 200).Body.String(); !strings.Contains(list, `"items":[]`) || !strings.Contains(list, `"canManage":false`) {
			t.Fatalf("lista vacía para el cajero: %s", list)
		}
		request("POST", "/api/v1/sellers", `{"name":"Juan"}`, cashier, 403)
		request("POST", "/api/v1/sellers", `{"name":"Juan"}`, manager, 403)
		request("POST", "/api/v1/sellers", `{"name":"   "}`, owner, 400)
		juan := readID(request("POST", "/api/v1/sellers", `{"name":"  Juan   Pérez "}`, owner, 201))
		request("POST", "/api/v1/sellers", `{"name":"juan pérez"}`, owner, 409)
		ana := readID(request("POST", "/api/v1/sellers", `{"name":"Ana"}`, owner, 201))
		other := readID(request("POST", "/api/v1/sellers", `{"name":"Ajeno"}`, otherOwner, 201))
		if list := request("GET", "/api/v1/sellers", "", owner, 200).Body.String(); !strings.Contains(list, `"name":"Juan Pérez"`) || !strings.Contains(list, `"canManage":true`) {
			t.Fatalf("lista del dueño: %s", list)
		}
		if list := request("GET", "/api/v1/sellers", "", cashier, 200).Body.String(); strings.Contains(list, other) {
			t.Fatalf("el cajero ve vendedores de otro comercio: %s", list)
		}
		pay := `[{"method":"debit","amount":"500.00"}]`
		cap, _ := json.Marshal(map[string]any{"product": map[string]string{"name": "Gorra"}, "storeId": one.StoreID, "locationId": location,
			"attributes": []map[string]string{{"name": "Talle", "role": "size"}},
			"variants":   []map[string]any{{"values": []string{"U"}, "sku": "", "barcode": map[string]string{"mode": "internal", "code": ""}, "price": "500", "quantity": 50}}})
		var capBody struct {
			Variants []struct{ Variant struct{ ID string } }
		}
		if err := json.Unmarshal(request("POST", "/api/v1/quick-products", string(cap), owner, 201, map[string]string{"Idempotency-Key": "gorra"}).Body.Bytes(), &capBody); err != nil {
			t.Fatal(err)
		}
		sale := func(actor *http.Cookie, key, extra, payments string, want int) *httptest.ResponseRecorder {
			t.Helper()
			body := `{"storeId":"` + one.StoreID + `","cashSessionId":"` + session + `","locationId":"` + location + `",` + extra +
				`"items":[{"variantId":"` + capBody.Variants[0].Variant.ID + `","quantity":1,"expectedUnitPrice":"500.00"}],"payments":` + payments + `}`
			return request("POST", "/api/v1/sales", body, actor, want, map[string]string{"Idempotency-Key": key})
		}
		// With active sellers a sale without one, with another commerce's seller or a malformed id is refused.
		if res := sale(cashier, "sin-vendedor", "", pay, 422).Body.String(); !strings.Contains(res, "sale_seller_required") {
			t.Fatalf("venta sin vendedor: %s", res)
		}
		sale(cashier, "vendedor-ajeno", `"sellerId":"`+other+`",`, pay, 409)
		sale(cashier, "vendedor-roto", `"sellerId":"no-es-uuid",`, pay, 400)
		res := sale(cashier, "con-vendedor", `"sellerId":"`+juan+`",`, pay, 201)
		if sold := res.Body.String(); !strings.Contains(sold, `"seller":{"id":"`+juan+`","name":"Juan Pérez"}`) {
			t.Fatalf("la venta no trae al vendedor: %s", sold)
		}
		saleID := readID(res)
		// Repeating the request returns the same sale.
		if again := readID(sale(cashier, "con-vendedor", `"sellerId":"`+juan+`",`, pay, 201)); again != saleID {
			t.Fatalf("reintento: %s ≠ %s", again, saleID)
		}
		anaSale := readID(sale(cashier, "venta-ana", `"sellerId":"`+ana+`",`, pay, 201))

		// The ticket and the history keep the name of the day; the history filters by seller.
		request("PATCH", "/api/v1/sellers/"+juan, `{"name":"Juancito"}`, owner, 200)
		if ticket := request("GET", "/api/v1/sales/"+saleID+"/ticket?store_id="+one.StoreID, "", cashier, 200).Body.String(); !strings.Contains(ticket, `"name":"Juan Pérez"`) {
			t.Fatalf("el ticket no conserva el nombre del día: %s", ticket)
		}
		mine := request("GET", "/api/v1/sales?store_id="+one.StoreID+"&seller_id="+juan, "", owner, 200).Body.String()
		if !strings.Contains(mine, saleID) || strings.Contains(mine, anaSale) || !strings.Contains(mine, `"seller":"Juan Pérez"`) {
			t.Fatalf("historial por vendedor: %s", mine)
		}
		request("GET", "/api/v1/sales?store_id="+one.StoreID+"&seller_id=no-es-uuid", "", owner, 400)

		// An inactive seller can't sell; with no active sellers left, sales go without one again.
		request("PATCH", "/api/v1/sellers/"+ana, `{"status":"inactive"}`, cashier, 403)
		request("PATCH", "/api/v1/sellers/"+ana, `{"status":"inactive"}`, owner, 200)
		request("PATCH", "/api/v1/sellers/"+ana, `{"status":"borrado"}`, owner, 400)
		request("PATCH", "/api/v1/sellers/"+other, `{"status":"inactive"}`, owner, 404)
		if res := sale(cashier, "ana-inactiva", `"sellerId":"`+ana+`",`, pay, 409).Body.String(); !strings.Contains(res, "sale_seller_unavailable") {
			t.Fatalf("vendedora inactiva: %s", res)
		}
		request("PATCH", "/api/v1/sellers/"+juan, `{"status":"inactive"}`, owner, 200)
		sale(cashier, "sin-vendedores-activos", "", pay, 201)

		// Commissions: on the ticket price; fiado counts as it is paid; returns are deducted.
		request("PATCH", "/api/v1/sellers/"+juan, `{"status":"active"}`, owner, 200)
		request("PATCH", "/api/v1/sellers/"+ana, `{"status":"active","commissionPercent":"5"}`, owner, 200)
		request("PATCH", "/api/v1/sellers/"+ana, `{"commissionPercent":"101"}`, owner, 400)
		request("PUT", "/api/v1/settings/seller-commission", `{"percent":"10"}`, manager, 403)
		request("PUT", "/api/v1/settings/seller-commission", `{"percent":"10"}`, owner, 200)
		paid := readID(sale(cashier, "juan-pagada", `"sellerId":"`+juan+`",`, pay, 201))
		var credit struct{ Credit struct{ ID string } }
		fiado := sale(cashier, "juan-fiada", `"sellerId":"`+juan+`","customerId":"`+customerID+`","onCredit":true,`, `[]`, 201)
		if err := json.Unmarshal(fiado.Body.Bytes(), &credit); err != nil || credit.Credit.ID == "" {
			t.Fatalf("venta fiada: %s", fiado.Body)
		}
		request("POST", "/api/v1/receivables/"+credit.Credit.ID+"/payments", `{"storeId":"`+one.StoreID+`","cashSessionId":"`+session+`","method":"cash","amount":"200"}`,
			cashier, 201, map[string]string{"Idempotency-Key": "cobro-juan"})
		request("POST", "/api/v1/sales/"+paid+"/return-operations", `{"storeId":"`+one.StoreID+`","reason":"No le quedó",
			"items":[{"variantId":"`+capBody.Variants[0].Variant.ID+`","quantity":1,"locationId":"`+location+`","disposition":"sellable"}],
			"refund":{"cashSessionId":"`+session+`","payments":[{"method":"debit","amount":"500.00"}]}}`, cashier, 201, map[string]string{"Idempotency-Key": "devuelve-juan"})
		zone, _ := time.LoadLocation("America/Argentina/Buenos_Aires")
		today := time.Now().In(zone).Format(time.DateOnly)
		period := "from_date=" + today + "&to_date=" + today
		request("GET", "/api/v1/seller-commissions?"+period, "", manager, 403)
		request("GET", "/api/v1/seller-commissions?from_date="+today+"&to_date=2020-01-01", "", owner, 400)
		var report struct {
			Items []struct {
				SellerID, Percent, Sales, Collected, Returns, Base, Commission string
				Count                                                          int
			}
		}
		if err := json.Unmarshal(request("GET", "/api/v1/seller-commissions?"+period, "", owner, 200).Body.Bytes(), &report); err != nil {
			t.Fatal(err)
		}
		found := map[string]bool{}
		for _, item := range report.Items {
			found[item.SellerID] = true
			switch item.SellerID {
			// Juan: 500 (earlier sale) + 500 paid + 0 of the fiado at checkout + 200 collected − 500 returned = 700, at 10 %.
			case juan:
				if item.Sales != "1000.00" || item.Collected != "200.00" || item.Returns != "-500.00" || item.Base != "700.00" || item.Percent != "10.00" || item.Commission != "70.00" || item.Count != 5 {
					t.Fatalf("comisión de Juan: %+v", item)
				}
			// Ana: 500 at her own 5 %.
			case ana:
				if item.Base != "500.00" || item.Percent != "5.00" || item.Commission != "25.00" {
					t.Fatalf("comisión de Ana: %+v", item)
				}
			}
		}
		if !found[juan] || !found[ana] || found[other] {
			t.Fatalf("vendedores del reporte: %+v", report.Items)
		}
		detail := request("GET", "/api/v1/sellers/"+juan+"/commissions?"+period, "", owner, 200).Body.String()
		if !strings.Contains(detail, `"kind":"credit_payment"`) || !strings.Contains(detail, `"onCredit":"500.00"`) || !strings.Contains(detail, `"amount":"-500.00"`) {
			t.Fatalf("detalle de Juan: %s", detail)
		}
		request("GET", "/api/v1/sellers/"+other+"/commissions?"+period, "", owner, 404)
		if csvBody := request("GET", "/api/v1/sellers/"+juan+"/commissions/csv?"+period, "", owner, 200).Body.String(); !strings.Contains(csvBody, "Cobro de fiado") ||
			!strings.Contains(csvBody, "Comisión 10.00 %") || !strings.Contains(csvBody, "70.00") {
			t.Fatalf("CSV de Juan: %s", csvBody)
		}
		settle := `{"fromDate":"` + today + `","toDate":"` + today + `","note":"Pagado en efectivo"}`
		request("POST", "/api/v1/sellers/"+juan+"/settlements", settle, manager, 403)
		paidOut := request("POST", "/api/v1/sellers/"+juan+"/settlements", settle, owner, 201).Body.String()
		if !strings.Contains(paidOut, `"commission":"70.00"`) || !strings.Contains(paidOut, `"percent":"10.00"`) {
			t.Fatalf("pago registrado: %s", paidOut)
		}
		request("POST", "/api/v1/sellers/"+juan+"/settlements", settle, owner, 409)
		if listed := request("GET", "/api/v1/seller-commissions?"+period, "", owner, 200).Body.String(); !strings.Contains(listed, `"note":"Pagado en efectivo"`) {
			t.Fatalf("el reporte no muestra el pago: %s", listed)
		}
		var settled struct{ ID string }
		_ = json.Unmarshal([]byte(paidOut), &settled)
		request("DELETE", "/api/v1/sellers/"+juan+"/settlements/"+settled.ID, "", owner, 204)
		request("DELETE", "/api/v1/sellers/"+juan+"/settlements/"+settled.ID, "", owner, 404)
		request("POST", "/api/v1/sellers/"+juan+"/settlements", settle, owner, 201)
		if history := request("GET", "/api/v1/sellers/"+juan+"/settlements", "", owner, 200).Body.String(); strings.Count(history, `"commission":"70.00"`) != 1 {
			t.Fatalf("historial de pagos: %s", history)
		}
		request("GET", "/api/v1/sellers/"+juan+"/settlements", "", manager, 403)
		if detail := request("GET", "/api/v1/sellers/"+juan+"/commissions?"+period, "", owner, 200).Body.String(); !strings.Contains(detail, `"products":"Gorra"`) {
			t.Fatalf("productos de los movimientos: %s", detail)
		}
	})

	t.Run("Filtros de productos", func(t *testing.T) {
		empty, _ := json.Marshal(map[string]any{"product": map[string]string{"name": "Bufanda sin stock"}, "storeId": one.StoreID, "locationId": location,
			"attributes": []map[string]string{{"name": "Talle", "role": "size"}},
			"variants":   []map[string]any{{"values": []string{"U"}, "sku": "", "barcode": map[string]string{"mode": "internal", "code": ""}, "price": "100", "quantity": 0}}})
		request("POST", "/api/v1/quick-products", string(empty), owner, 201, map[string]string{"Idempotency-Key": "bufanda"})
		names := func(query string) string {
			t.Helper()
			var page struct {
				Items []struct{ Name, CreatedAt string }
			}
			if err := json.Unmarshal(request("GET", "/api/v1/products?"+query, "", owner, 200).Body.Bytes(), &page); err != nil {
				t.Fatal(err)
			}
			list := []string{}
			for _, item := range page.Items {
				if item.CreatedAt == "" {
					t.Fatalf("producto sin fecha de carga: %+v", item)
				}
				list = append(list, item.Name)
			}
			return strings.Join(list, ",")
		}
		store := "store_id=" + one.StoreID
		if in := names(store + "&stock=in"); !strings.Contains(in, "Gorra") || strings.Contains(in, "Bufanda") {
			t.Fatalf("con stock: %s", in)
		}
		if out := names(store + "&stock=out"); !strings.Contains(out, "Bufanda") || strings.Contains(out, "Gorra") {
			t.Fatalf("sin stock: %s", out)
		}
		if low := names(store + "&stock=low"); strings.Contains(low, "Bufanda") {
			t.Fatalf("pocas unidades no incluye lo que no tiene stock: %s", low)
		}
		if newest := names("sort=newest"); !strings.HasPrefix(newest, "Bufanda") {
			t.Fatalf("más nuevos primero: %s", newest)
		}
		zone, _ := time.LoadLocation("America/Argentina/Buenos_Aires")
		today := time.Now().In(zone).Format(time.DateOnly)
		if all := names("created_from=" + today + "&created_to=" + today); !strings.Contains(all, "Bufanda") {
			t.Fatalf("cargados hoy: %s", all)
		}
		if none := names("created_to=2020-01-01"); none != "" {
			t.Fatalf("cargados antes de 2020: %s", none)
		}
		var best struct {
			Products []struct {
				Product  string
				NetUnits int64
				Variants []struct {
					Size                     string
					UnitsSold, ReturnedUnits int64
					NetUnits, Available      int64
				}
			}
			Sizes []struct {
				Value    string
				NetUnits int64
			}
		}
		body := request("GET", "/api/v1/reports/best-sellers?store_id="+one.StoreID+"&from_date="+today+"&to_date="+today, "", owner, 200).Body.Bytes()
		if err := json.Unmarshal(body, &best); err != nil {
			t.Fatal(err)
		}
		found := false
		for _, product := range best.Products {
			if product.Product == "Gorra" {
				found = true
				variant := product.Variants[0]
				if variant.Size != "U" || variant.ReturnedUnits < 1 || variant.NetUnits != variant.UnitsSold-variant.ReturnedUnits || variant.Available < 1 {
					t.Fatalf("Gorra por talle: %+v", product)
				}
			}
			if strings.HasPrefix(product.Product, "Bufanda") {
				t.Fatalf("lo que no se vendió no entra al ranking: %s", body)
			}
		}
		if !found || len(best.Sizes) == 0 {
			t.Fatalf("más vendidos: %s", body)
		}
		request("GET", "/api/v1/reports/best-sellers?store_id="+one.StoreID+"&from_date="+today+"&to_date=2020-01-01", "", owner, 400)
		request("GET", "/api/v1/products?stock=in", "", owner, 400)
		request("GET", "/api/v1/products?created_from=2026-13-01", "", owner, 400)
		request("GET", "/api/v1/products?sort=precio", "", owner, 400)
	})

	t.Run("Cambiar el vendedor de una venta", func(t *testing.T) {
		var ids []string
		rows, err := db.Query(ctx, "SELECT s.id FROM sellers s JOIN tenants t ON t.id=s.tenant_id WHERE t.slug='tienda-uno' AND s.status='active' ORDER BY s.name")
		if err != nil {
			t.Fatal(err)
		}
		for rows.Next() {
			var id string
			if err := rows.Scan(&id); err != nil {
				t.Fatal(err)
			}
			ids = append(ids, id)
		}
		if len(ids) < 2 {
			t.Fatalf("hacen falta dos vendedores: %v", ids)
		}
		// A sale left without seller, as when nobody was chosen.
		var noSeller string
		if err := db.QueryRow(ctx, "SELECT id FROM sales WHERE seller_id IS NULL ORDER BY created_at LIMIT 1").Scan(&noSeller); err != nil {
			t.Fatalf("no hay venta sin vendedor: %v", err)
		}
		change := func(actor *http.Cookie, sale, seller string, want int) string {
			t.Helper()
			return request("PUT", "/api/v1/sales/"+sale+"/seller", `{"storeId":"`+one.StoreID+`","sellerId":"`+seller+`"}`, actor, want).Body.String()
		}
		change(cashier, noSeller, ids[0], 403)
		change(manager, noSeller, ids[0], 403)
		change(owner, noSeller, "no-es-uuid", 400)
		if res := change(owner, noSeller, ids[0], 200); !strings.Contains(res, `"seller":{"id":"`+ids[0]) {
			t.Fatalf("asignar vendedor: %s", res)
		}
		change(owner, noSeller, ids[1], 200)
		change(owner, noSeller, ids[1], 200)
		var changes int
		var last string
		if err := db.QueryRow(ctx, "SELECT count(*),max(to_seller_id::text) FILTER (WHERE from_seller_id IS NOT NULL) FROM sale_seller_changes WHERE sale_id=$1", noSeller).Scan(&changes, &last); err != nil || changes != 2 || last != ids[1] {
			t.Fatalf("registro de cambios de vendedor: %d %s %v", changes, last, err)
		}
		if detail := request("GET", "/api/v1/sales/"+noSeller+"?store_id="+one.StoreID, "", owner, 200).Body.String(); !strings.Contains(detail, `"canEdit":true`) {
			t.Fatalf("el dueño puede editar: %s", detail)
		}
	})

	t.Run("Rol Mostrador", func(t *testing.T) {
		body, _ := json.Marshal(map[string]any{"name": "Mostrador", "email": "mostrador@example.test", "role": "COUNTER",
			"password": staffPassword, "storeIds": []string{one.StoreID}})
		request("POST", "/api/v1/users", strings.Replace(string(body), "mostrador@", "otro-mostrador@", 1), manager, 403)
		request("POST", "/api/v1/users", string(body), owner, 201)
		counter := loginAs("tienda-uno", "mostrador@example.test", staffPassword)
		for actor, want := range map[*http.Cookie]string{counter: `"canDiscount":true`, cashier: `"canDiscount":false`} {
			if got := request("GET", "/api/v1/cash-registers?store_id="+one.StoreID, "", actor, 200).Body.String(); !strings.Contains(got, want) {
				t.Fatalf("descuentos: esperado %s en %s", want, got)
			}
		}
		// Sees the sales of a cash session opened by someone else.
		var cashierSale string
		if err := db.QueryRow(ctx, "SELECT s.id FROM sales s JOIN cash_sessions cs ON cs.id=s.cash_session_id JOIN users u ON u.id=cs.opened_by WHERE u.email='cashier@example.test' LIMIT 1").Scan(&cashierSale); err != nil {
			t.Fatal(err)
		}
		if got := request("GET", "/api/v1/sales?store_id="+one.StoreID+"&limit=100", "", counter, 200).Body.String(); !strings.Contains(got, cashierSale) {
			t.Fatalf("el mostrador debería ver las ventas de toda la sucursal: %s", got)
		}
		detail := request("GET", "/api/v1/sales/"+cashierSale+"?store_id="+one.StoreID, "", counter, 200).Body.String()
		if !strings.Contains(detail, `"canVoid":false`) || !strings.Contains(detail, `"canEdit":false`) {
			t.Fatalf("el mostrador no edita ni anula: %s", detail)
		}
		request("POST", "/api/v1/sales/"+cashierSale+"/void", `{"storeId":"`+one.StoreID+`","reason":"No corresponde"}`, counter, 403)
		request("PUT", "/api/v1/settings/seller-commission", `{"percent":"10"}`, counter, 403)
		request("POST", "/api/v1/locations", `{"storeId":"`+one.StoreID+`","code":"X","name":"X","type":"sales_floor","isSellable":true}`, counter, 403)
		request("GET", "/api/v1/users", "", counter, 403)
		// Creates and edits customers, and marks them as wholesale without being able to touch prices.
		created := readID(request("POST", "/api/v1/customers", `{"storeId":"`+one.StoreID+`","name":"Mayorista del mostrador","phone":"","wholesale":true}`, counter, 201))
		edited := request("PATCH", "/api/v1/customers/"+created, `{"storeId":"`+one.StoreID+`","name":"Mayorista del mostrador SRL","phone":"11","wholesale":false}`, counter, 200).Body.String()
		if !strings.Contains(edited, `"wholesale":false`) || !strings.Contains(edited, "SRL") {
			t.Fatalf("el mostrador no pudo editar el cliente: %s", edited)
		}
		request("PATCH", "/api/v1/customers/"+created, `{"storeId":"`+one.StoreID+`","name":"Mayorista del mostrador SRL","phone":"11","wholesale":true}`, cashier, 403)
		request("PUT", "/api/v1/settings/wholesale", `{"cashPercent":-30,"minUnits":0}`, counter, 403)
	})

	t.Run("Corregir venta", func(t *testing.T) {
		execSQL(t, ctx, db, "UPDATE tenants SET payment_adjustments='{}',wholesale_payment_adjustments='{}',wholesale_min_units=0")
		var sellers []string
		rows, err := db.Query(ctx, "SELECT s.id FROM sellers s JOIN tenants t ON t.id=s.tenant_id WHERE t.slug='tienda-uno' AND s.status='active' ORDER BY s.name")
		if err != nil {
			t.Fatal(err)
		}
		for rows.Next() {
			var id string
			_ = rows.Scan(&id)
			sellers = append(sellers, id)
		}
		balance := func(variant string) (n int) {
			t.Helper()
			if err := db.QueryRow(ctx, "SELECT quantity_on_hand FROM stock_balances WHERE variant_id=$1 AND location_id=$2", variant, location).Scan(&n); err != nil {
				t.Fatal(err)
			}
			return
		}
		expected := func() (v string) {
			t.Helper()
			if err := db.QueryRow(ctx, `SELECT (cs.opening_cash+coalesce((SELECT sum(amount) FROM cash_movements WHERE cash_session_id=cs.id),0))::text
				FROM cash_sessions cs WHERE id=$1`, session).Scan(&v); err != nil {
				t.Fatal(err)
			}
			return
		}
		m0, l0, cash0 := balance(medium), balance(large), expected()
		original := read(sale(cashier, "corregir-original", `"sellerId":"`+sellers[0]+`",`, `[{"method":"cash","amount":"21001.09","cashReceived":"21001.09"}]`, 201))
		var number string
		_ = db.QueryRow(ctx, "SELECT sale_number::text FROM sales WHERE id=$1", original.ID).Scan(&number)
		// The size was wrong (only one L, not 2 M + 3 L) and it was paid with debit, by the other seller.
		fix := func(actor *http.Cookie, key string, want int) *httptest.ResponseRecorder {
			t.Helper()
			body := `{"storeId":"` + one.StoreID + `","cashSessionId":"` + session + `","locationId":"` + location + `","replacesSaleId":"` + original.ID + `",` +
				`"sellerId":"` + sellers[1] + `","items":[{"variantId":"` + large + `","quantity":1,"expectedUnitPrice":"333.33"}],"payments":[{"method":"debit","amount":"333.33"}]}`
			return request("POST", "/api/v1/sales", body, actor, want, map[string]string{"Idempotency-Key": key})
		}
		fix(cashier, "corregir-cajera", 403)
		fix(manager, "corregir-encargada", 403)
		fixed := read(fix(owner, "corregir-duena", 201))
		if fixed.ID != original.ID || fixed.Total != "333.33" {
			t.Fatalf("la venta corregida conserva su id: %+v", fixed)
		}
		var after, payments string
		var count int
		if err := db.QueryRow(ctx, `SELECT sale_number::text,(SELECT string_agg(method||':'||amount,',') FROM sale_payments WHERE sale_id=s.id),
			(SELECT count(*) FROM sales WHERE sale_number=s.sale_number AND store_id=s.store_id) FROM sales s WHERE id=$1`, original.ID).Scan(&after, &payments, &count); err != nil {
			t.Fatal(err)
		}
		if after != number || payments != "debit:333.33" || count != 1 {
			t.Fatalf("número %s→%s, pagos %s, repetidas %d", number, after, payments, count)
		}
		if balance(medium) != m0 || balance(large) != l0-1 {
			t.Fatalf("stock tras corregir: M %d (antes %d), L %d (antes %d)", balance(medium), m0, balance(large), l0)
		}
		if got := expected(); got != cash0 {
			t.Fatalf("el efectivo de la venta original sigue en la caja: %s, antes %s", got, cash0)
		}
		var corrections int
		if err := db.QueryRow(ctx, "SELECT count(*) FROM sale_corrections WHERE sale_id=$1 AND before_snapshot->'sale'->>'total'='21001.09'", original.ID).Scan(&corrections); err != nil || corrections != 1 {
			t.Fatalf("registro de la corrección: %d %v", corrections, err)
		}
		// Retrying the same charge does not correct twice.
		if again := read(fix(owner, "corregir-duena", 201)); again.ID != original.ID {
			t.Fatalf("reintento: %+v", again)
		}
		if res := request("POST", "/api/v1/sales", `{"storeId":"`+one.StoreID+`","cashSessionId":"`+session+`","locationId":"`+location+`","replacesSaleId":"no-es-uuid","items":[{"variantId":"`+large+`","quantity":1,"expectedUnitPrice":"333.33"}],"payments":[{"method":"debit","amount":"333.33"}]}`,
			owner, 400, map[string]string{"Idempotency-Key": "corregir-malo"}).Body.String(); !strings.Contains(res, "invalid") {
			t.Fatalf("id inválido: %s", res)
		}
	})

	t.Run("Anular venta", func(t *testing.T) {
		// Earlier steps left discounts and sellers configured: start from plain prices with one seller.
		execSQL(t, ctx, db, "UPDATE tenants SET payment_adjustments='{}',wholesale_payment_adjustments='{}',wholesale_min_units=0")
		var seller string
		if err := db.QueryRow(ctx, "SELECT s.id FROM sellers s JOIN tenants t ON t.id=s.tenant_id WHERE t.slug='tienda-uno' AND s.status='active' ORDER BY s.name LIMIT 1").Scan(&seller); err != nil {
			t.Fatal(err)
		}
		stock := func() (m, l int) {
			t.Helper()
			if err := db.QueryRow(ctx, `SELECT (SELECT quantity_on_hand FROM stock_balances WHERE variant_id=$1 AND location_id=$3),
				(SELECT quantity_on_hand FROM stock_balances WHERE variant_id=$2 AND location_id=$3)`, medium, large, location).Scan(&m, &l); err != nil {
				t.Fatal(err)
			}
			return
		}
		cash := func() string {
			t.Helper()
			var expected string
			if err := db.QueryRow(ctx, `SELECT (cs.opening_cash+coalesce((SELECT sum(amount) FROM cash_movements WHERE cash_session_id=cs.id),0))::text
				FROM cash_sessions cs WHERE id=$1`, session).Scan(&expected); err != nil {
				t.Fatal(err)
			}
			return expected
		}
		withSeller := `"sellerId":"` + seller + `",`
		m0, l0 := stock()
		cash0 := cash()
		id := readID(sale(cashier, "anular-efectivo", withSeller, `[{"method":"cash","amount":"21001.09","cashReceived":"21001.09"}]`, 201))
		if m, l := stock(); m != m0-2 || l != l0-3 {
			t.Fatalf("la venta no descontó stock: %d %d", m, l)
		}
		detail := request("GET", "/api/v1/sales/"+id+"?store_id="+one.StoreID, "", owner, 200).Body.String()
		if !strings.Contains(detail, `"canVoid":true`) {
			t.Fatalf("el dueño debería poder anular: %s", detail)
		}
		if detail := request("GET", "/api/v1/sales/"+id+"?store_id="+one.StoreID, "", cashier, 200).Body.String(); !strings.Contains(detail, `"canVoid":false`) {
			t.Fatalf("la cajera no anula: %s", detail)
		}
		void := func(actor *http.Cookie, sale, reason string, want int) string {
			t.Helper()
			body, _ := json.Marshal(map[string]string{"storeId": one.StoreID, "reason": reason})
			return request("POST", "/api/v1/sales/"+sale+"/void", string(body), actor, want).Body.String()
		}
		void(cashier, id, "Era una prueba", 403)
		void(manager, id, "Era una prueba", 403)
		void(otherOwner, id, "Era una prueba", 404)
		void(owner, id, "x", 400)
		if res := void(owner, id, "Era una prueba", 200); !strings.Contains(res, `"total":"21001.09"`) {
			t.Fatalf("anulación: %s", res)
		}
		if m, l := stock(); m != m0 || l != l0 {
			t.Fatalf("el stock no volvió: %d %d (antes %d %d)", m, l, m0, l0)
		}
		if got := cash(); got != cash0 {
			t.Fatalf("el efectivo de la venta sigue en la caja: %s, antes %s", got, cash0)
		}
		request("GET", "/api/v1/sales/"+id+"?store_id="+one.StoreID, "", owner, 404)
		void(owner, id, "Era una prueba", 404)
		var reason, snapshot string
		if err := db.QueryRow(ctx, "SELECT reason,snapshot->'items'->0->>'sku' FROM sale_voids WHERE sale_id=$1", id).Scan(&reason, &snapshot); err != nil || reason != "Era una prueba" || snapshot == "" {
			t.Fatalf("registro de la anulación: %q %q %v", reason, snapshot, err)
		}
		// Outside a void the records stay immutable.
		if _, err := db.Exec(ctx, "DELETE FROM stock_movements WHERE variant_id=$1", medium); err == nil || !strings.Contains(err.Error(), "inmutables") {
			t.Fatalf("los movimientos de stock deberían seguir inmutables: %v", err)
		}
		if _, err := db.Exec(ctx, "DELETE FROM sale_voids"); err == nil {
			t.Fatal("las anulaciones deberían ser inmutables")
		}

		// Like a test sale returned the same day: the sale, its return and the cash refund all go.
		m0, l0 = stock()
		cash0 = cash()
		returned := readID(sale(cashier, "anular-devuelta", withSeller, `[{"method":"cash","amount":"21001.09","cashReceived":"21001.09"}]`, 201))
		request("POST", "/api/v1/sales/"+returned+"/return-operations", `{"storeId":"`+one.StoreID+`","reason":"Prueba",
			"items":[{"variantId":"`+medium+`","quantity":1,"locationId":"`+location+`","disposition":"sellable"}],
			"refund":{"cashSessionId":"`+session+`","payments":[{"method":"cash","amount":"10000.55"}]}}`, cashier, 201, map[string]string{"Idempotency-Key": "anular-devuelve"})
		void(owner, returned, "Venta de prueba", 200)
		if m, l := stock(); m != m0 || l != l0 {
			t.Fatalf("stock tras anular una venta devuelta: %d %d (antes %d %d)", m, l, m0, l0)
		}
		if got := cash(); got != cash0 {
			t.Fatalf("caja tras anular una venta devuelta: %s, antes %s", got, cash0)
		}
		var left int
		if err := db.QueryRow(ctx, `SELECT (SELECT count(*) FROM sale_returns WHERE sale_id=$1)+(SELECT count(*) FROM sale_return_refunds WHERE sale_id=$1)
			+(SELECT count(*) FROM stock_movements WHERE sale_id=$1)+(SELECT count(*) FROM cash_movements WHERE sale_id=$1)`, returned).Scan(&left); err != nil || left != 0 {
			t.Fatalf("quedaron registros de la venta anulada: %d %v", left, err)
		}

		// A fiado without payments goes with its debt; one with payments does not.
		fiado := readID(sale(cashier, "anular-fiado", withSeller+`"customerId":"`+customerID+`","onCredit":true,`, `[]`, 201))
		void(owner, fiado, "Cliente equivocado", 200)
		var debts int
		if err := db.QueryRow(ctx, "SELECT count(*) FROM receivables WHERE sale_id=$1", fiado).Scan(&debts); err != nil || debts != 0 {
			t.Fatalf("el fiado anulado sigue: %d %v", debts, err)
		}
		var credit struct{ Credit struct{ ID string } }
		paidFiado := sale(cashier, "anular-fiado-abonado", withSeller+`"customerId":"`+customerID+`","onCredit":true,`, `[]`, 201)
		if err := json.Unmarshal(paidFiado.Body.Bytes(), &credit); err != nil {
			t.Fatal(err)
		}
		request("POST", "/api/v1/receivables/"+credit.Credit.ID+"/payments", `{"storeId":"`+one.StoreID+`","cashSessionId":"`+session+`","method":"cash","amount":"100"}`,
			cashier, 201, map[string]string{"Idempotency-Key": "abono-anular"})
		if res := void(owner, readID(paidFiado), "Cliente equivocado", 409); !strings.Contains(res, "sale_void_blocked") {
			t.Fatalf("fiado con abonos: %s", res)
		}

		// A sale whose cash went out of the drawer cannot be voided: the count would go below zero.
		spent := readID(sale(cashier, "anular-sin-efectivo", withSeller, `[{"method":"cash","amount":"21001.09","cashReceived":"21001.09"}]`, 201))
		out := cash()
		request("POST", "/api/v1/cash-sessions/"+session+"/movements", `{"storeId":"`+one.StoreID+`","type":"manual_out","amount":"`+out+`","reason":"Retiro"}`,
			owner, 201, map[string]string{"Idempotency-Key": "retiro-todo"})
		if res := void(owner, spent, "Prueba", 409); !strings.Contains(res, "sale_void_cash") {
			t.Fatalf("sin efectivo en la caja: %s", res)
		}

		// Once the cash session is closed, a sale of it is solved with a return instead.
		closed := readID(sale(cashier, "anular-caja-cerrada", withSeller, `[{"method":"debit","amount":"21001.09"}]`, 201))
		request("POST", "/api/v1/cash-sessions/"+session+"/close", `{"storeId":"`+one.StoreID+`","declaredCash":"`+cash()+`"}`, cashier, 200)
		if res := void(owner, closed, "Prueba", 409); !strings.Contains(res, "sale_void_closed") {
			t.Fatalf("caja cerrada: %s", res)
		}
	})
}

type ReturnPreviewResult struct {
	ReplacementTotal string `json:"replacementTotal"`
	Charge           string `json:"charge"`
	Refund           string `json:"refund"`
}
