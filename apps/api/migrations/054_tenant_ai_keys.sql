-- Each commerce can bring its own AI key (Claude or Gemini) to read supplier invoices.
-- The key is stored encrypted (AES-256-GCM with SECRETS_KEY from the API environment, bound to the tenant
-- and provider); only its last four characters are kept in clear to show which key is loaded.
CREATE TABLE tenant_ai_keys (
    tenant_id uuid PRIMARY KEY REFERENCES tenants(id),
    provider text NOT NULL CHECK (provider IN ('anthropic', 'gemini')),
    key_nonce bytea NOT NULL CHECK (octet_length(key_nonce) = 12),
    key_ciphertext bytea NOT NULL CHECK (octet_length(key_ciphertext) BETWEEN 17 AND 1024),
    key_hint text NOT NULL CHECK (char_length(key_hint) BETWEEN 1 AND 4),
    updated_by uuid NOT NULL,
    updated_at timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (tenant_id, updated_by) REFERENCES users(tenant_id, id)
);
