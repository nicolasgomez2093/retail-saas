-- Voiding a sale: the owner removes a sale entered by mistake (a test, a wrong product). The sale and everything it
-- moved (stock, cash, a return of it) are deleted, so reports, the cash count and commissions no longer see it, and a
-- copy of what was deleted stays here with the reason and who did it.
INSERT INTO permissions(code) VALUES ('sales:void');
INSERT INTO role_permissions(role_code, permission_code) VALUES ('OWNER', 'sales:void');

CREATE TABLE sale_voids (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL,
    store_id uuid NOT NULL,
    sale_id uuid NOT NULL,
    sale_number bigint NOT NULL,
    total numeric(18,2) NOT NULL,
    reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 3 AND 200),
    snapshot jsonb NOT NULL,
    voided_by uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    UNIQUE (tenant_id, sale_id),
    FOREIGN KEY (tenant_id, store_id) REFERENCES stores(tenant_id, id),
    FOREIGN KEY (tenant_id, voided_by) REFERENCES users(tenant_id, id)
);
CREATE INDEX sale_voids_by_store ON sale_voids(tenant_id, store_id, created_at DESC);

CREATE FUNCTION reject_sale_void_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Las anulaciones de ventas son inmutables';
END;
$$;
CREATE TRIGGER sale_voids_immutable BEFORE UPDATE OR DELETE ON sale_voids
    FOR EACH ROW EXECUTE FUNCTION reject_sale_void_change();

-- The records of a sale stay immutable, except for a DELETE inside a void: the transaction that voids sets
-- retail.sale_void to the id of the sale, and only rows of that sale can go.
-- Refund allocations carry the refund, not the sale.
CREATE OR REPLACE FUNCTION reject_sale_return_change() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    voided text := current_setting('retail.sale_void', true);
    row jsonb := to_jsonb(OLD);
BEGIN
    IF TG_OP = 'DELETE' AND voided IS NOT NULL AND voided <> '' AND (row->>'sale_id' = voided OR (row ? 'refund_id' AND EXISTS (
        SELECT 1 FROM sale_return_refunds f WHERE f.tenant_id = OLD.tenant_id AND f.id = (row->>'refund_id')::uuid AND f.sale_id::text = voided))) THEN
        RETURN OLD;
    END IF;
    RAISE EXCEPTION 'Las recepciones de devoluciones son inmutables';
END;
$$;

CREATE OR REPLACE FUNCTION reject_stock_movement_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' AND current_setting('retail.sale_void', true) = OLD.sale_id::text THEN
        RETURN OLD;
    END IF;
    RAISE EXCEPTION 'Los movimientos de stock son inmutables';
END;
$$;

CREATE OR REPLACE FUNCTION reject_cash_movement_change() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' AND current_setting('retail.sale_void', true) = OLD.sale_id::text THEN
        RETURN OLD;
    END IF;
    RAISE EXCEPTION 'Los movimientos de caja son inmutables';
END;
$$;
