-- Sellers: the people who serve customers in the shop. They are not users (no login): the shop computer
-- stays signed in with one account and each sale names who sold it, for the history and commissions.
CREATE TABLE sellers (
    tenant_id uuid NOT NULL REFERENCES tenants(id),
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    name text NOT NULL CHECK (char_length(name) BETWEEN 1 AND 40 AND name = btrim(name)),
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id)
);
CREATE UNIQUE INDEX sellers_name_unique ON sellers (tenant_id, lower(name));

-- The seller of a sale, with the name it had that day (renaming a seller does not rewrite old tickets).
ALTER TABLE sales
    ADD COLUMN seller_id uuid,
    ADD COLUMN seller_name_snapshot text NOT NULL DEFAULT '',
    ADD FOREIGN KEY (tenant_id, seller_id) REFERENCES sellers(tenant_id, id),
    ADD CHECK ((seller_id IS NULL) = (seller_name_snapshot = ''));
CREATE INDEX sales_by_seller ON sales (tenant_id, seller_id, created_at) WHERE seller_id IS NOT NULL;
