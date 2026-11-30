-- Optional contact and identity details of a customer: email, address and national ID (DNI, CUIT).
ALTER TABLE customers
    ADD COLUMN email text NOT NULL DEFAULT '' CHECK (char_length(email) <= 254),
    ADD COLUMN address text NOT NULL DEFAULT '' CHECK (char_length(address) <= 200),
    ADD COLUMN document text NOT NULL DEFAULT '' CHECK (char_length(document) <= 20);
