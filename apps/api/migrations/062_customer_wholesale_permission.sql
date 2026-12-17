-- Marking a customer as wholesale changes what they pay. Besides whoever manages prices,
-- the shop counter (Mostrador) may do it, without being able to change prices.
INSERT INTO permissions(code) VALUES ('customers:wholesale');
INSERT INTO role_permissions(role_code, permission_code) VALUES
    ('OWNER', 'customers:wholesale'),
    ('COUNTER', 'customers:wholesale');
