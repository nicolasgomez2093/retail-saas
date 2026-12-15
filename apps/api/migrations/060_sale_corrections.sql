-- Correcting a sale: the owner reloads it in the cart, changes size, quantity, payment, customer or seller and
-- charges again. The sale keeps its id, number and time; what it was before stays here.
CREATE TABLE sale_corrections (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL,
    store_id uuid NOT NULL,
    sale_id uuid NOT NULL,
    sale_number bigint NOT NULL,
    before_snapshot jsonb NOT NULL,
    edited_by uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (tenant_id, store_id) REFERENCES stores(tenant_id, id),
    FOREIGN KEY (tenant_id, edited_by) REFERENCES users(tenant_id, id)
);
CREATE INDEX sale_corrections_by_sale ON sale_corrections(tenant_id, sale_id, created_at);
CREATE TRIGGER sale_corrections_immutable BEFORE UPDATE OR DELETE ON sale_corrections
    FOR EACH ROW EXECUTE FUNCTION reject_sale_void_change();
