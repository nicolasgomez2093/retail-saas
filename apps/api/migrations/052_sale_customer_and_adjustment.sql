-- A sale can name its customer even when it is paid in full (the ticket shows name and DNI), and can carry
-- one discount or surcharge for the whole cart: set by hand or by the payment method chosen.

ALTER TABLE sales
    ADD COLUMN customer_id uuid,
    ADD COLUMN customer_name_snapshot text NOT NULL DEFAULT '',
    ADD COLUMN customer_document_snapshot text NOT NULL DEFAULT '',
    ADD COLUMN adjustment_percent smallint NOT NULL DEFAULT 0 CHECK (adjustment_percent BETWEEN -50 AND 50),
    ADD COLUMN adjustment_source text NOT NULL DEFAULT '' CHECK (
        (adjustment_percent = 0 AND adjustment_source = '') OR (adjustment_percent <> 0 AND adjustment_source IN ('payment','manual'))),
    ADD FOREIGN KEY (tenant_id,store_id,customer_id) REFERENCES customers(tenant_id,store_id,id);

-- Sales on credit already named their customer through the receivable: carry it over.
UPDATE sales s SET customer_id=r.customer_id, customer_name_snapshot=r.customer_name_snapshot
FROM receivables r WHERE (r.tenant_id,r.store_id,r.sale_id)=(s.tenant_id,s.store_id,s.id);

CREATE INDEX sales_by_customer ON sales(tenant_id,store_id,customer_id,created_at) WHERE customer_id IS NOT NULL;

-- The whole-cart adjustment is folded into each line's unit price, so returns and reports keep working
-- on unit_price. list_unit_price keeps the list price whenever the unit price differs from it.
ALTER TABLE sale_items DROP CONSTRAINT sale_items_check;
ALTER TABLE sale_items ADD CONSTRAINT sale_items_list_price_check CHECK (
    (discount_percent = 0 AND list_unit_price IS NULL)
    OR (list_unit_price IS NOT NULL AND list_unit_price >= 0 AND list_unit_price <> 'NaN'::numeric));

-- Percent applied to the whole cart when it is paid with a single method, e.g. {"cash": -10, "credit": 15}.
ALTER TABLE tenants ADD COLUMN payment_adjustments jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(payment_adjustments) = 'object');
