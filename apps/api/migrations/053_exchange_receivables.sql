-- The difference owed on an exchange can be left on credit (fiado). That fiado belongs to the exchange,
-- so a sale can have its own fiado plus the ones of its exchanges.

-- Debt credits of a return already check that the sale has a fiado; they now point at the sale itself.
ALTER TABLE sale_return_debt_credits DROP CONSTRAINT sale_return_debt_credits_tenant_id_store_id_sale_id_fkey;
ALTER TABLE sale_return_debt_credits ADD FOREIGN KEY (tenant_id,store_id,sale_id) REFERENCES sales(tenant_id,store_id,id);

ALTER TABLE receivables ADD COLUMN exchange_id uuid,
    ADD FOREIGN KEY (tenant_id,exchange_id) REFERENCES sale_return_exchanges(tenant_id,id),
    ADD UNIQUE (tenant_id,exchange_id);
ALTER TABLE receivables DROP CONSTRAINT receivables_tenant_id_store_id_sale_id_key;
-- Still one fiado per sale for the sale itself.
CREATE UNIQUE INDEX receivables_one_per_sale ON receivables(tenant_id,store_id,sale_id) WHERE exchange_id IS NULL;
