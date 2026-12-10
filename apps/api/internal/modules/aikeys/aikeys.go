// Package aikeys keeps the AI key a commerce brings to read supplier invoices (Claude or Gemini).
// The key is encrypted at rest and never leaves the API again: screens only see its provider and last
// four characters.
package aikeys

import (
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
	"time"
	"unicode"

	"retail-platform/api/internal/modules/auth"
	"retail-platform/api/internal/modules/tenancy"

	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
)

const (
	Anthropic = "anthropic"
	Gemini    = "gemini"
)

var (
	ErrProvider = errors.New("elegí Claude o Gemini")
	ErrKeyShape = errors.New("pegá la clave completa, sin espacios")
	// ErrNoSecrets means the server cannot encrypt keys: SECRETS_KEY is missing from its environment.
	ErrNoSecrets = errors.New("el servidor todavía no puede guardar claves de IA: falta configurar SECRETS_KEY")
	// ErrKeyRejected means the provider answered that the key is not valid.
	ErrKeyRejected = errors.New("el proveedor rechazó la clave: revisá que esté completa y activa")
	// ErrKeyUnchecked means the provider could not be reached to check the key.
	ErrKeyUnchecked = errors.New("no pudimos comprobar la clave con el proveedor; probá de nuevo en un rato")
	// ErrKeyLost means the stored key no longer decrypts (SECRETS_KEY changed): it has to be loaded again.
	ErrKeyLost = errors.New("la clave de IA guardada ya no se puede usar: volvé a cargarla en Configuración")
)

// Settings is what a screen may know about the commerce's key.
type Settings struct {
	Provider   string     `json:"provider"`
	Configured bool       `json:"configured"`
	Hint       string     `json:"hint"`
	UpdatedAt  *time.Time `json:"updatedAt"`
	// ServerKey says the server has its own Claude key, used while the commerce has none.
	ServerKey bool `json:"serverKey"`
	// CanStore says the server can encrypt keys (SECRETS_KEY is set).
	CanStore bool `json:"canStore"`
}

// Checker asks the provider whether a key works, without spending on a reading.
type Checker func(ctx context.Context, provider, key string) error

type Service struct {
	db        *pgxpool.Pool
	aead      cipher.AEAD
	serverKey bool
	check     Checker
}

// ParseSecret decodes SECRETS_KEY: 32 random bytes in standard base64. Empty is allowed and turns storing off.
func ParseSecret(value string) ([]byte, error) {
	value = strings.TrimSpace(value)
	if value == "" {
		return nil, nil
	}
	secret, err := base64.StdEncoding.DecodeString(value)
	if err != nil || len(secret) != 32 {
		return nil, fmt.Errorf("SECRETS_KEY debe ser de 32 bytes en base64 (openssl rand -base64 32)")
	}
	return secret, nil
}

func New(db *pgxpool.Pool, secret []byte, serverKey bool, check Checker) (Service, error) {
	service := Service{db: db, serverKey: serverKey, check: check}
	if len(secret) == 0 {
		return service, nil
	}
	block, err := aes.NewCipher(secret)
	if err != nil {
		return Service{}, err
	}
	if service.aead, err = cipher.NewGCM(block); err != nil {
		return Service{}, err
	}
	return service, nil
}

// additional binds a ciphertext to its commerce and provider: a row copied elsewhere does not decrypt.
func additional(tenantID, provider string) []byte {
	return []byte("retail-ai-key|" + tenantID + "|" + provider)
}

func (s Service) requireOwner(ctx context.Context, q interface {
	QueryRow(context.Context, string, ...any) pgx.Row
}, actor auth.Identity) error {
	var allowed bool
	if err := q.QueryRow(ctx, `SELECT EXISTS(SELECT 1 FROM user_roles ur JOIN role_permissions rp ON rp.role_code=ur.role_code
		JOIN users u ON (u.tenant_id,u.id)=(ur.tenant_id,ur.user_id) JOIN tenants t ON t.id=u.tenant_id
		WHERE ur.tenant_id=$1 AND ur.user_id=$2 AND rp.permission_code='users:manage_tenant' AND u.status='active' AND t.status='active')`,
		actor.TenantID, actor.UserID).Scan(&allowed); err != nil {
		return err
	}
	if !allowed {
		return auth.ErrForbidden
	}
	return nil
}

// Get is for whoever administers the commerce (users:manage_tenant).
func (s Service) Get(ctx context.Context, actor auth.Identity) (Settings, error) {
	if err := s.requireOwner(ctx, s.db, actor); err != nil {
		return Settings{}, err
	}
	result := Settings{ServerKey: s.serverKey, CanStore: s.aead != nil}
	var updated time.Time
	err := s.db.QueryRow(ctx, `SELECT provider,key_hint,updated_at FROM tenant_ai_keys WHERE tenant_id=$1`, actor.TenantID).
		Scan(&result.Provider, &result.Hint, &updated)
	if errors.Is(err, pgx.ErrNoRows) {
		return result, nil
	}
	if err != nil {
		return Settings{}, err
	}
	result.Configured, result.UpdatedAt = true, &updated
	return result, nil
}

// Save checks the key with the provider and stores it encrypted, replacing the previous one.
func (s Service) Save(ctx context.Context, actor auth.Identity, provider, key string) (Settings, error) {
	key = strings.TrimSpace(key)
	if provider != Anthropic && provider != Gemini {
		return Settings{}, ErrProvider
	}
	if len(key) < 20 || len(key) > 512 || strings.IndexFunc(key, func(r rune) bool { return r > unicode.MaxASCII || unicode.IsSpace(r) || !unicode.IsPrint(r) }) >= 0 {
		return Settings{}, ErrKeyShape
	}
	if s.aead == nil {
		return Settings{}, ErrNoSecrets
	}
	// Only the owner may spend on a check.
	if err := s.requireOwner(ctx, s.db, actor); err != nil {
		return Settings{}, err
	}
	if s.check != nil {
		if err := s.check(ctx, provider, key); err != nil {
			return Settings{}, err
		}
	}
	nonce := make([]byte, s.aead.NonceSize())
	if _, err := rand.Read(nonce); err != nil {
		return Settings{}, err
	}
	sealed := s.aead.Seal(nil, nonce, []byte(key), additional(actor.TenantID, provider))
	err := pgx.BeginTxFunc(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) error {
		if err := tenancy.LockActive(ctx, tx, actor.TenantID); err != nil {
			return err
		}
		if err := s.requireOwner(ctx, tx, actor); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `INSERT INTO tenant_ai_keys(tenant_id,provider,key_nonce,key_ciphertext,key_hint,updated_by)
			VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (tenant_id) DO UPDATE SET provider=EXCLUDED.provider,key_nonce=EXCLUDED.key_nonce,
			key_ciphertext=EXCLUDED.key_ciphertext,key_hint=EXCLUDED.key_hint,updated_by=EXCLUDED.updated_by,updated_at=now()`,
			actor.TenantID, provider, nonce, sealed, key[len(key)-4:], actor.UserID)
		return err
	})
	if err != nil {
		return Settings{}, err
	}
	return s.Get(ctx, actor)
}

// Remove deletes the commerce's key; readings fall back to the server key, if there is one.
func (s Service) Remove(ctx context.Context, actor auth.Identity) (Settings, error) {
	err := pgx.BeginTxFunc(ctx, s.db, pgx.TxOptions{}, func(tx pgx.Tx) error {
		if err := tenancy.LockActive(ctx, tx, actor.TenantID); err != nil {
			return err
		}
		if err := s.requireOwner(ctx, tx, actor); err != nil {
			return err
		}
		_, err := tx.Exec(ctx, `DELETE FROM tenant_ai_keys WHERE tenant_id=$1`, actor.TenantID)
		return err
	})
	if err != nil {
		return Settings{}, err
	}
	return s.Get(ctx, actor)
}

// Resolve returns the commerce's own provider and key for a reading. ok is false when it has none:
// callers then use the server key.
func (s Service) Resolve(ctx context.Context, tenantID string) (provider, key string, ok bool, err error) {
	var nonce, sealed []byte
	err = s.db.QueryRow(ctx, `SELECT provider,key_nonce,key_ciphertext FROM tenant_ai_keys WHERE tenant_id=$1`, tenantID).
		Scan(&provider, &nonce, &sealed)
	if errors.Is(err, pgx.ErrNoRows) {
		return "", "", false, nil
	}
	if err != nil {
		return "", "", false, err
	}
	if s.aead == nil {
		return "", "", false, ErrKeyLost
	}
	plain, openErr := s.aead.Open(nil, nonce, sealed, additional(tenantID, provider))
	if openErr != nil {
		return "", "", false, ErrKeyLost
	}
	return provider, string(plain), true, nil
}
