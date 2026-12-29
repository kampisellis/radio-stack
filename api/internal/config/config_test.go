package config

import (
	"os"
	"path/filepath"
	"testing"
)

func TestLoadStationsFileObjectAndArray(t *testing.T) {
	dir := t.TempDir()

	// Canonical object schema with site_name, allowed_hosts, and station theme.
	objPath := filepath.Join(dir, "stations.json")
	objJSON := `{
		"site_name": "test wave fm",
		"allowed_hosts": ["radio.test.internal", "public.test.org"],
		"stations": [
			{
				"slug": "alpha",
				"name": "ALPHA",
				"description": "Ambient & Dub",
				"mount": "/listen/alpha",
				"badge": " NEW ",
				"theme": {"accent": "#11aa22", "bg": "#000000", "menuBg": "#101010", "menuText": "#11aa22"}
			}
		]
	}`
	if err := os.WriteFile(objPath, []byte(objJSON), 0o600); err != nil {
		t.Fatal(err)
	}

	sf, err := LoadStationsFile(objPath)
	if err != nil {
		t.Fatalf("LoadStationsFile object failed: %v", err)
	}
	if sf.SiteName != "test wave fm" {
		t.Fatalf("expected site_name 'test wave fm', got %q", sf.SiteName)
	}
	if len(sf.Stations) != 1 || sf.Stations[0].Theme.Accent != "#11aa22" || sf.Stations[0].Badge != " NEW " {
		t.Fatalf("unexpected stations parsed: %+v", sf.Stations)
	}
	cfg := &Config{
		SiteName:     sf.SiteName,
		Stations:     sf.Stations,
		AllowedHosts: sf.AllowedHosts,
	}
	if err := cfg.NormalizeAndValidate(); err != nil {
		t.Fatalf("NormalizeAndValidate failed: %v", err)
	}
	if cfg.Stations[0].Badge != "NEW" {
		t.Fatalf("expected trimmed badge 'NEW', got %q", cfg.Stations[0].Badge)
	}

	// Alias radio_name works when site_name is omitted.
	aliasPath := filepath.Join(dir, "alias.json")
	if err := os.WriteFile(aliasPath, []byte(`{"radio_name":"alias fm","stations":[{"slug":"beta","name":"BETA"}]}`), 0o600); err != nil {
		t.Fatal(err)
	}
	sfAlias, err := LoadStationsFile(aliasPath)
	if err != nil {
		t.Fatalf("LoadStationsFile alias failed: %v", err)
	}
	if sfAlias.SiteName != "alias fm" {
		t.Fatalf("expected radio_name alias to populate SiteName, got %q", sfAlias.SiteName)
	}

	// Bare array format also supported.
	arrPath := filepath.Join(dir, "array.json")
	if err := os.WriteFile(arrPath, []byte(`[{"slug":"gamma","name":"GAMMA"}]`), 0o600); err != nil {
		t.Fatal(err)
	}
	sfArr, err := LoadStationsFile(arrPath)
	if err != nil {
		t.Fatalf("LoadStationsFile array failed: %v", err)
	}
	if len(sfArr.Stations) != 1 || sfArr.Stations[0].Slug != "gamma" {
		t.Fatalf("unexpected array stations: %+v", sfArr.Stations)
	}
}

func TestValidateHostAndOriginProductionVsMockMode(t *testing.T) {
	baseStations := []Station{{Slug: "one", Name: "ONE", Mount: "/listen/one"}}

	prod := &Config{
		SiteName:     "custom radio",
		Stations:     baseStations,
		AllowedHosts: []string{"radio.prod.test", "lan.prod.test"},
		MockMode:     false,
	}
	if err := prod.NormalizeAndValidate(); err != nil {
		t.Fatalf("prod validate failed: %v", err)
	}

	// Production accepts configured host with https scheme.
	host, scheme, ok := prod.ValidateHost("radio.prod.test")
	if !ok || host != "radio.prod.test" || scheme != "https" {
		t.Fatalf("expected trusted host https, got (%q, %q, %v)", host, scheme, ok)
	}
	// Production rejects localhost, 127.0.0.1, and unknown hosts.
	for _, bad := range []string{"localhost:3100", "127.0.0.1:3100", "evil.attacker.tld", "radio.prod.test/evil"} {
		if _, _, ok := prod.ValidateHost(bad); ok {
			t.Fatalf("production must reject host %q", bad)
		}
	}
	// Production Origin requires https and allowlisted host (and rejects non-443 ports).
	if !prod.ValidateOrigin("https://radio.prod.test") {
		t.Fatal("expected https allowed origin to pass")
	}
	for _, badOrigin := range []string{"http://radio.prod.test", "https://radio.prod.test:8443", "http://localhost:3100", "http://127.0.0.1:3100", "https://evil.tld", ""} {
		if prod.ValidateOrigin(badOrigin) {
			t.Fatalf("production must reject origin %q", badOrigin)
		}
	}

	// MOCK_MODE explicitly permits localhost and 127.0.0.1 with http://.
	mockCfg := &Config{
		SiteName:     "custom radio",
		Stations:     baseStations,
		AllowedHosts: []string{"radio.prod.test"},
		MockMode:     true,
	}
	if err := mockCfg.NormalizeAndValidate(); err != nil {
		t.Fatalf("mock validate failed: %v", err)
	}

	for _, localHost := range []string{"localhost:3100", "127.0.0.1:3100", "[::1]:3100", "localhost"} {
		h, sch, ok := mockCfg.ValidateHost(localHost)
		if !ok || sch != "http" || h == "" {
			t.Fatalf("MOCK_MODE should allow local host %q with http, got (%q, %q, %v)", localHost, h, sch, ok)
		}
	}
	for _, localOrigin := range []string{"http://localhost:3100", "http://127.0.0.1:3100", "http://[::1]:3100", "https://radio.prod.test"} {
		if !mockCfg.ValidateOrigin(localOrigin) {
			t.Fatalf("MOCK_MODE should allow origin %q", localOrigin)
		}
	}
	if mockCfg.ValidateOrigin("http://evil.example") {
		t.Fatal("MOCK_MODE must still reject untrusted external origins")
	}
}

func TestAbsoluteBinaryPathValidation(t *testing.T) {
	cfg := &Config{
		SiteName:     "test",
		Stations:     []Station{{Slug: "one", Name: "ONE"}},
		AllowedHosts: []string{"a.test"},
		FFmpegPath:   "relative/ffmpeg",
	}
	if err := cfg.NormalizeAndValidate(); err == nil {
		t.Fatal("expected error for non-absolute --ffmpeg-path")
	}

	cfg.FFmpegPath = "/nix/store/fake/bin/ffmpeg"
	cfg.FFprobePath = "ffprobe"
	if err := cfg.NormalizeAndValidate(); err == nil {
		t.Fatal("expected error for non-absolute --ffprobe-path")
	}

	cfg.FFprobePath = "/nix/store/fake/bin/ffprobe"
	if err := cfg.NormalizeAndValidate(); err != nil {
		t.Fatalf("expected absolute paths to validate, got: %v", err)
	}
}

func TestResolveSecretLoadCredentialAndFlags(t *testing.T) {
	dir := t.TempDir()
	credDir := filepath.Join(dir, "creds")
	if err := os.MkdirAll(credDir, 0o700); err != nil {
		t.Fatal(err)
	}

	explicitFile := filepath.Join(dir, "explicit-token")
	if err := os.WriteFile(explicitFile, []byte("from-flag-file\n"), 0o400); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(credDir, "internal-token"), []byte("from-load-credential\n"), 0o400); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(credDir, "admin-token"), []byte("admin-from-cred\n"), 0o400); err != nil {
		t.Fatal(err)
	}

	t.Setenv("TEST_INTERNAL_TOKEN", "from-env")
	t.Setenv("TEST_ADMIN_TOKEN", "admin-from-env")

	// 1. Explicit flag file takes highest precedence.
	tok, err := ResolveSecret(explicitFile, credDir, "internal-token", "TEST_INTERNAL_TOKEN")
	if err != nil || tok != "from-flag-file" {
		t.Fatalf("expected explicit flag file token, got (%q, %v)", tok, err)
	}

	// 2. $CREDENTIALS_DIRECTORY/<name> takes precedence over env var.
	tok2, err := ResolveSecret("", credDir, "internal-token", "TEST_INTERNAL_TOKEN")
	if err != nil || tok2 != "from-load-credential" {
		t.Fatalf("expected LoadCredential internal-token, got (%q, %v)", tok2, err)
	}
	tokAdmin, err := ResolveSecret("", credDir, "admin-token", "TEST_ADMIN_TOKEN")
	if err != nil || tokAdmin != "admin-from-cred" {
		t.Fatalf("expected LoadCredential admin-token, got (%q, %v)", tokAdmin, err)
	}

	// 3. Falls back to env var when credential file does not exist.
	tokEnv, err := ResolveSecret("", credDir, "missing-token", "TEST_INTERNAL_TOKEN")
	if err != nil || tokEnv != "from-env" {
		t.Fatalf("expected env fallback token, got (%q, %v)", tokEnv, err)
	}

	// 4. Explicit missing file returns an error.
	if _, err := ResolveSecret(filepath.Join(dir, "does-not-exist"), credDir, "internal-token", "TEST_INTERNAL_TOKEN"); err == nil {
		t.Fatal("expected error for missing explicit token file")
	}
}
