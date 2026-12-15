-- Wholesale customers: the commerce marks some customers as wholesale, and a sale to one of them paid with a
-- single method takes the wholesale percent for that method instead of the general one.
ALTER TABLE customers ADD COLUMN wholesale boolean NOT NULL DEFAULT false;

-- Same shape as payment_adjustments, e.g. {"cash": -20, "transfer": -15}.
ALTER TABLE tenants ADD COLUMN wholesale_payment_adjustments jsonb NOT NULL DEFAULT '{}'::jsonb
    CHECK (jsonb_typeof(wholesale_payment_adjustments) = 'object');

-- A sale of at least this many units counts as wholesale even for a customer who is not one (0 = off),
-- and the seller may then mark that customer as wholesale.
ALTER TABLE tenants ADD COLUMN wholesale_min_units integer NOT NULL DEFAULT 0
    CHECK (wholesale_min_units BETWEEN 0 AND 10000);
