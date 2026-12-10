package config

import (
	"fmt"

	"net"
	"net/url"
	"os"
	"retail-platform/api/internal/modules/aikeys"
	"strconv"
	"strings"
)

type Config struct {
	DatabaseURL string
	Addr        string
	WebOrigin   string
	Secure      bool
	// TrustedProxies lists the reverse proxies (IP or CIDR) allowed to set X-Forwarded-For.
	TrustedProxies []string
	// AnthropicAPIKey turns on reading supplier invoices from a photo. Empty leaves that feature off.
	AnthropicAPIKey string
	// SecretsKey (SECRETS_KEY, 32 bytes in base64) encrypts the AI keys each commerce loads. Empty turns that off.
	SecretsKey []byte
}

func Load() (Config, error) {
	cfg := Config{
		DatabaseURL:     os.Getenv("DATABASE_URL"),
		Addr:            env("HTTP_ADDR", ":8080"),
		WebOrigin:       env("WEB_ORIGIN", "http://localhost:5173"),
		AnthropicAPIKey: strings.TrimSpace(os.Getenv("ANTHROPIC_API_KEY")),
	}
	if cfg.DatabaseURL == "" {
		return Config{}, fmt.Errorf("DATABASE_URL es obligatoria")
	}
	secure, err := strconv.ParseBool(env("COOKIE_SECURE", "true"))
	if err != nil {
		return Config{}, fmt.Errorf("COOKIE_SECURE debe ser booleano")
	}
	origin, err := url.Parse(cfg.WebOrigin)
	if err != nil || origin.Hostname() == "" || origin.User != nil || cfg.WebOrigin != origin.Scheme+"://"+origin.Host ||
		!(origin.Scheme == "https" && secure ||
			origin.Scheme == "http" && !secure && (origin.Hostname() == "localhost" || origin.Hostname() == "127.0.0.1")) {
		return Config{}, fmt.Errorf("WEB_ORIGIN debe ser un origen HTTPS o HTTP local con COOKIE_SECURE=false")
	}
	cfg.Secure = secure
	if cfg.SecretsKey, err = aikeys.ParseSecret(os.Getenv("SECRETS_KEY")); err != nil {
		return Config{}, err
	}
	for _, entry := range strings.Split(os.Getenv("TRUSTED_PROXIES"), ",") {
		if entry = strings.TrimSpace(entry); entry == "" {
			continue
		}
		if _, _, err := net.ParseCIDR(entry); err != nil && net.ParseIP(entry) == nil {
			return Config{}, fmt.Errorf("TRUSTED_PROXIES debe ser una lista de IP o CIDR separadas por coma")
		}
		cfg.TrustedProxies = append(cfg.TrustedProxies, entry)
	}
	return cfg, nil
}

func env(key, fallback string) string {
	if value := os.Getenv(key); value != "" {
		return value
	}
	return fallback
}
