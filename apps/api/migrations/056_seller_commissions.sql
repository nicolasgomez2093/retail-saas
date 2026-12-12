-- Commissions: one percent for every seller, which a seller can override with their own.
ALTER TABLE tenants ADD COLUMN seller_commission_percent numeric(5,2) NOT NULL DEFAULT 0
    CHECK (seller_commission_percent BETWEEN 0 AND 100);
ALTER TABLE sellers ADD COLUMN commission_percent numeric(5,2)
    CHECK (commission_percent BETWEEN 0 AND 100);

-- A settled period: what was paid to a seller for some days, frozen as it was computed when paying.
CREATE TABLE seller_settlements (
    tenant_id uuid NOT NULL,
    id uuid NOT NULL DEFAULT gen_random_uuid(),
    seller_id uuid NOT NULL,
    from_date date NOT NULL,
    to_date date NOT NULL CHECK (to_date >= from_date),
    base_amount numeric(18,2) NOT NULL CHECK (base_amount <> 'NaN'::numeric),
    commission_percent numeric(5,2) NOT NULL CHECK (commission_percent BETWEEN 0 AND 100),
    commission numeric(18,2) NOT NULL CHECK (commission <> 'NaN'::numeric),
    note text NOT NULL DEFAULT '' CHECK (char_length(note) <= 200),
    paid_by uuid NOT NULL,
    paid_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (tenant_id, id),
    FOREIGN KEY (tenant_id, seller_id) REFERENCES sellers(tenant_id, id),
    FOREIGN KEY (tenant_id, paid_by) REFERENCES users(tenant_id, id)
);
CREATE INDEX seller_settlements_by_seller ON seller_settlements (tenant_id, seller_id, from_date);
