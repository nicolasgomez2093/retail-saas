-- The owner can also fix who made a sale (a sale left without seller, or the wrong one). Commissions follow the
-- sale, so each change is kept: who changed it, when, from whom to whom.
INSERT INTO permissions(code) VALUES ('sales:edit');
INSERT INTO role_permissions(role_code, permission_code) VALUES ('OWNER', 'sales:edit');

CREATE TABLE sale_seller_changes (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL,
    sale_id uuid NOT NULL,
    from_seller_id uuid,
    from_seller_name text NOT NULL,
    to_seller_id uuid NOT NULL,
    to_seller_name text NOT NULL,
    changed_by uuid NOT NULL,
    created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    FOREIGN KEY (tenant_id, changed_by) REFERENCES users(tenant_id, id)
);
CREATE INDEX sale_seller_changes_by_sale ON sale_seller_changes(tenant_id, sale_id, created_at);
CREATE TRIGGER sale_seller_changes_immutable BEFORE UPDATE OR DELETE ON sale_seller_changes
    FOR EACH ROW EXECUTE FUNCTION reject_sale_void_change();
