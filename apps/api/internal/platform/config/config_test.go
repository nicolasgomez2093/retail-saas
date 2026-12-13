package config

import "testing"

func TestExtraWebOrigins(t *testing.T) {
	t.Setenv("DATABASE_URL", "postgres://x")
	t.Setenv("WEB_ORIGIN", "https://retail.example.com")
	t.Setenv("COOKIE_SECURE", "true")
	t.Setenv("EXTRA_WEB_ORIGINS", " https://retail2.example.com ,")
	cfg, err := Load()
	if err != nil {
		t.Fatal(err)
	}
	if !cfg.AllowsOrigin("https://retail.example.com") || !cfg.AllowsOrigin("https://retail2.example.com") {
		t.Fatal("los dos frentes deben estar permitidos")
	}
	if cfg.AllowsOrigin("https://otro.example.com") || cfg.AllowsOrigin("") {
		t.Fatal("un origen no configurado no debe pasar")
	}
	for _, bad := range []string{"http://retail2.example.com", "https://retail2.example.com/ruta", "https://u@retail2.example.com"} {
		t.Setenv("EXTRA_WEB_ORIGINS", bad)
		if _, err := Load(); err == nil {
			t.Fatalf("%q debería rechazarse", bad)
		}
	}
}
