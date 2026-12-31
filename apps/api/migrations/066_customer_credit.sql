-- Saldo a favor de los clientes: lo que queda de un cambio o una devolución para compras futuras.
-- También el que da el dueño a mano (un sorteo, un regalo). El saldo es siempre la suma de los movimientos.
-- Entra con un reintegro por 'store_credit' o a mano, y sale al pagar con él una venta, un fiado o la
-- diferencia de un cambio, o si el dueño lo quita. No mueve la caja.
CREATE TABLE customer_credit_movements (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL,
    store_id uuid NOT NULL,
    customer_id uuid NOT NULL,
    amount numeric(18,2) NOT NULL CHECK (amount <> 0 AND amount <> 'NaN'::numeric),
    -- La venta de la que sale el saldo, la que se paga con él o la del fiado que se paga. Nula si es a mano.
    sale_id uuid,
    refund_id uuid,
    receivable_payment_id uuid,
    -- El cambio cuya diferencia se paga con el saldo.
    exchange_id uuid,
    -- Solo los movimientos a mano llevan motivo y clave propia.
    reason text NOT NULL DEFAULT '' CHECK (char_length(reason) <= 200),
    idempotency_key text,
    created_by uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    CHECK ((sale_id IS NULL) = (reason <> '')),
    CHECK ((sale_id IS NULL) = (idempotency_key IS NOT NULL)),
    CHECK (sale_id IS NOT NULL OR num_nonnulls(refund_id,receivable_payment_id,exchange_id) = 0),
    CHECK (sale_id IS NULL OR (amount > 0) = (refund_id IS NOT NULL)),
    CHECK (num_nonnulls(refund_id,receivable_payment_id,exchange_id) <= 1),
    UNIQUE (tenant_id,refund_id),
    UNIQUE (tenant_id,receivable_payment_id),
    UNIQUE (tenant_id,exchange_id),
    UNIQUE (tenant_id,idempotency_key),
    FOREIGN KEY (tenant_id,store_id,customer_id) REFERENCES customers(tenant_id,store_id,id),
    FOREIGN KEY (tenant_id,store_id,sale_id) REFERENCES sales(tenant_id,store_id,id),
    FOREIGN KEY (tenant_id,refund_id) REFERENCES sale_return_refunds(tenant_id,id),
    FOREIGN KEY (tenant_id,receivable_payment_id) REFERENCES receivable_payments(tenant_id,id),
    FOREIGN KEY (tenant_id,exchange_id) REFERENCES sale_return_exchanges(tenant_id,id),
    FOREIGN KEY (tenant_id,created_by) REFERENCES users(tenant_id,id)
);
CREATE INDEX customer_credit_movements_by_customer ON customer_credit_movements(tenant_id,customer_id,created_at DESC,id DESC);
CREATE INDEX customer_credit_movements_by_sale ON customer_credit_movements(tenant_id,sale_id);
-- Una venta usa el saldo una sola vez.
CREATE UNIQUE INDEX customer_credit_movements_sale_use ON customer_credit_movements(tenant_id,sale_id)
    WHERE num_nonnulls(refund_id,receivable_payment_id,exchange_id) = 0;

-- Inmutable, salvo al anular la venta (migración 058).
CREATE FUNCTION protect_customer_credit_movement() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' AND current_setting('retail.sale_void', true) = OLD.sale_id::text THEN
        RETURN OLD;
    END IF;
    RAISE EXCEPTION 'Los movimientos de saldo a favor son inmutables';
END;
$$;
CREATE TRIGGER customer_credit_movements_immutable BEFORE UPDATE OR DELETE ON customer_credit_movements
    FOR EACH ROW EXECUTE FUNCTION protect_customer_credit_movement();

ALTER TABLE receivable_payments DROP CONSTRAINT receivable_payments_method_check,
    ADD CONSTRAINT receivable_payments_method_check CHECK (method IN ('cash','transfer','debit','credit','qr','store_credit'));
ALTER TABLE sale_return_refunds DROP CONSTRAINT sale_return_refunds_method_check,
    ADD CONSTRAINT sale_return_refunds_method_check CHECK (method IN ('cash','transfer','debit','credit','qr','store_credit'));
ALTER TABLE sale_return_refund_allocations DROP CONSTRAINT sale_return_refund_allocations_method_check,
    ADD CONSTRAINT sale_return_refund_allocations_method_check CHECK (method IN ('cash','transfer','debit','credit','qr','store_credit'));
ALTER TABLE sale_return_exchange_charges DROP CONSTRAINT sale_return_exchange_charges_method_check,
    ADD CONSTRAINT sale_return_exchange_charges_method_check CHECK (method IN ('cash','transfer','debit','credit','qr','store_credit'));
ALTER TABLE sale_return_exchange_charge_payments DROP CONSTRAINT sale_return_exchange_charge_payments_method_check,
    ADD CONSTRAINT sale_return_exchange_charge_payments_method_check CHECK (method IN ('cash','transfer','debit','credit','qr','store_credit'));
