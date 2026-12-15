-- Mostrador: the shop counter. Sells and charges like a cashier, opens and closes the cash, and also gives discounts
-- or surcharges by hand and sees every cash session and sale of its store. No stock, purchases, prices or settings.
INSERT INTO roles(code) VALUES ('COUNTER');
INSERT INTO role_permissions(role_code, permission_code) VALUES
    ('COUNTER', 'cash:operate'),
    ('COUNTER', 'cash:supervise'),
    ('COUNTER', 'catalog:read'),
    ('COUNTER', 'inventory:read'),
    ('COUNTER', 'pricing:read'),
    ('COUNTER', 'stores:read');
