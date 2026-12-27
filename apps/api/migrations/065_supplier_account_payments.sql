-- Pago a un proveedor por una o varias compras, de una o varias sucursales.
-- Lleva varios medios (por ejemplo, cheques a 30, 60 y 90 días), un descuento
-- acordado y saldo a favor. Lo que cubre de cada compra queda en
-- purchase_order_payments, así el saldo de cada pedido se sigue calculando ahí.
CREATE TABLE supplier_payments (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL,
    -- Sucursal desde la que se registró; las compras pueden ser de otras.
    store_id uuid NOT NULL,
    supplier_id uuid NOT NULL,
    paid_on date NOT NULL,
    discount numeric(18,2) NOT NULL DEFAULT 0 CHECK (discount >= 0 AND discount <> 'NaN'::numeric),
    discount_reason text NOT NULL DEFAULT '' CHECK (char_length(discount_reason) <= 120),
    credit_used numeric(18,2) NOT NULL DEFAULT 0 CHECK (credit_used >= 0 AND credit_used <> 'NaN'::numeric),
    note text NOT NULL DEFAULT '' CHECK (char_length(note) <= 300),
    created_by uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    voided_at timestamptz,
    voided_by uuid,
    void_reason text NOT NULL DEFAULT '' CHECK (char_length(void_reason) <= 300),
    idempotency_key text NOT NULL,
    request_hash bytea NOT NULL CHECK (length(request_hash)=32),
    UNIQUE (tenant_id,id),
    UNIQUE (tenant_id,idempotency_key),
    CHECK ((voided_at IS NULL) = (voided_by IS NULL)),
    FOREIGN KEY (tenant_id,store_id) REFERENCES stores(tenant_id,id),
    FOREIGN KEY (tenant_id,supplier_id) REFERENCES suppliers(tenant_id,id),
    FOREIGN KEY (tenant_id,created_by) REFERENCES users(tenant_id,id),
    FOREIGN KEY (tenant_id,voided_by) REFERENCES users(tenant_id,id)
);
CREATE INDEX supplier_payments_by_supplier ON supplier_payments(tenant_id,supplier_id,created_at DESC);

-- Cada cheque, transferencia o entrega de efectivo del pago. Se puede anular
-- uno solo (un cheque rechazado) sin tocar los demás.
CREATE TABLE supplier_payment_tenders (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL,
    supplier_payment_id uuid NOT NULL,
    position integer NOT NULL CHECK (position > 0),
    method text NOT NULL CHECK (method IN ('cash','transfer','check','card','other')),
    amount numeric(18,2) NOT NULL CHECK (amount > 0 AND amount <> 'NaN'::numeric),
    check_due_on date CHECK (check_due_on IS NULL OR method='check'),
    reference text NOT NULL DEFAULT '' CHECK (char_length(reference) <= 80),
    voided_at timestamptz,
    voided_by uuid,
    void_reason text NOT NULL DEFAULT '' CHECK (char_length(void_reason) <= 300),
    UNIQUE (tenant_id,supplier_payment_id,id),
    UNIQUE (tenant_id,supplier_payment_id,position),
    CHECK ((voided_at IS NULL) = (voided_by IS NULL)),
    FOREIGN KEY (tenant_id,supplier_payment_id) REFERENCES supplier_payments(tenant_id,id),
    FOREIGN KEY (tenant_id,voided_by) REFERENCES users(tenant_id,id)
);

-- 'discount' cancela deuda sin ser plata pagada; 'credit' usa saldo a favor.
-- Los dos existen solo como parte de un pago al proveedor.
ALTER TABLE purchase_order_payments
    ADD COLUMN supplier_payment_id uuid,
    ADD COLUMN supplier_payment_tender_id uuid,
    DROP CONSTRAINT purchase_order_payments_method_check,
    ADD CONSTRAINT purchase_order_payments_method_check CHECK (method IN ('cash','transfer','check','card','other','discount','credit')),
    ADD CONSTRAINT purchase_order_payments_part_check CHECK (
        CASE WHEN supplier_payment_id IS NULL THEN supplier_payment_tender_id IS NULL AND method NOT IN ('discount','credit')
        ELSE (supplier_payment_tender_id IS NULL) = (method IN ('discount','credit')) END),
    ADD FOREIGN KEY (tenant_id,supplier_payment_id) REFERENCES supplier_payments(tenant_id,id),
    ADD FOREIGN KEY (tenant_id,supplier_payment_id,supplier_payment_tender_id)
        REFERENCES supplier_payment_tenders(tenant_id,supplier_payment_id,id);
CREATE INDEX purchase_order_payments_by_supplier_payment ON purchase_order_payments(tenant_id,supplier_payment_id)
    WHERE supplier_payment_id IS NOT NULL;
CREATE INDEX purchase_orders_by_supplier ON purchase_orders(tenant_id,supplier_id,ordered_at,id);
