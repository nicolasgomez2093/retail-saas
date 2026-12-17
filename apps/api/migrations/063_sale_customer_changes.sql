-- The owner can fix whom a sale was for. A fiado moves with it to the new customer. Each change is kept.
CREATE TABLE sale_customer_changes (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL,
    sale_id uuid NOT NULL,
    from_customer_id uuid,
    from_customer_name text NOT NULL,
    to_customer_id uuid,
    to_customer_name text NOT NULL,
    changed_by uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (tenant_id, changed_by) REFERENCES users(tenant_id, id)
);
CREATE INDEX sale_customer_changes_by_sale ON sale_customer_changes(tenant_id, sale_id, created_at);
CREATE TRIGGER sale_customer_changes_immutable BEFORE UPDATE OR DELETE ON sale_customer_changes
    FOR EACH ROW EXECUTE FUNCTION reject_sale_void_change();
