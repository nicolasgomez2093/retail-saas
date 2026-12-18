-- Adding or removing a product's photos, without editing the product: the owner and the shop counter (Mostrador).
INSERT INTO permissions(code) VALUES ('catalog:photos');
INSERT INTO role_permissions(role_code, permission_code) VALUES
    ('OWNER', 'catalog:photos'),
    ('COUNTER', 'catalog:photos');
