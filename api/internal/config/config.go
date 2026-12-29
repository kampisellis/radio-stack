package config

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"
)

var slugPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,31}$`)

// Theme defines the visual color palette exposed per station in /api/state.
type Theme struct {
	Accent   string `json:"accent"`
	Bg       string `json:"bg"`
	MenuBg   string `json:"menuBg"`
	MenuText string `json:"menuText"`
}

// Station defines a single radio station loaded from stations.json.
type Station struct {
	Slug        string `json:"slug"`
	Name        string `json:"name"`
	Description string `json:"description"`
	Mount       string `json:"mount"`
	Badge       string `json:"badge,omitempty"`
	Theme       Theme  `json:"theme"`
}

// StationsFile is the JSON schema for stations.json.
type StationsFile struct {
	SiteName     string    `json:"site_name"`
	RadioName    string    `json:"radio_name,omitempty"` // accepted as alias for site_name
	AllowedHosts []string  `json:"allowed_hosts,omitempty"`
	Stations     []Station `json:"stations"`
}

// Config holds the full runtime configuration of radio-api.
type Config struct {
	ListenAddr          string
	SiteName            string
	Stations            []Station
	AllowedHosts        []string
	RadioDir            string
	StateDir            string
	CacheDir            string
	FrontendDir         string
	IcecastURL          string
	NtfyURL             string
	FFmpegPath          string
	FFprobePath         string
	ScanInterval        time.Duration
	StabilityAge        time.Duration
	IcecastPollInterval time.Duration
	NtfyMinInterval     time.Duration
	SSEKeepalive        time.Duration
	SSEMaxPerIP         int
	SSEMaxGlobal        int
	PartyMaxPerIP       int
	PartyMaxGlobal      int
	InternalAPIToken    string
	AdminToken          string
	MockMode            bool

	stationBySlug  map[string]Station
	stationByMount map[string]Station
	allowedHostSet map[string]struct{}
}

// LoadStationsFile parses stations.json. It supports both the canonical object
// format ({site_name, allowed_hosts, stations}) and a bare JSON array of stations.
func LoadStationsFile(path string) (*StationsFile, error) {
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read stations config %q: %w", path, err)
	}
	trimmed := strings.TrimSpace(string(raw))
	if len(trimmed) == 0 {
		return nil, fmt.Errorf("stations config %q is empty", path)
	}

	var sf StationsFile
	if strings.HasPrefix(trimmed, "[") {
		if err := json.Unmarshal(raw, &sf.Stations); err != nil {
			return nil, fmt.Errorf("parse stations array %q: %w", path, err)
		}
		return &sf, nil
	}

	if err := json.Unmarshal(raw, &sf); err != nil {
		return nil, fmt.Errorf("parse stations config %q: %w", path, err)
	}
	if sf.SiteName == "" && sf.RadioName != "" {
		sf.SiteName = sf.RadioName
	}
	return &sf, nil
}

// NormalizeAndValidate validates Config fields and builds lookup indexes.
func (c *Config) NormalizeAndValidate() error {
	c.SiteName = strings.TrimSpace(c.SiteName)
	if c.SiteName == "" {
		return errors.New("site_name must be configured via stations.json or --site-name")
	}
	if len(c.Stations) == 0 {
		return errors.New("at least one station must be configured in stations.json")
	}

	if c.ListenAddr == "" {
		c.ListenAddr = "127.0.0.1:3100"
	}
	if c.ScanInterval <= 0 {
		c.ScanInterval = 2 * time.Minute
	}
	if c.StabilityAge < 0 {
		c.StabilityAge = 0
	}
	if c.IcecastPollInterval <= 0 {
		c.IcecastPollInterval = 2 * time.Second
	}
	if c.NtfyMinInterval <= 0 {
		c.NtfyMinInterval = 5 * time.Minute
	}
	if c.SSEKeepalive <= 0 {
		c.SSEKeepalive = 15 * time.Second
	}
	if c.SSEMaxPerIP <= 0 {
		c.SSEMaxPerIP = 15
	}
	if c.SSEMaxGlobal <= 0 {
		c.SSEMaxGlobal = 100
	}
	if c.PartyMaxPerIP <= 0 {
		c.PartyMaxPerIP = 12
	}
	if c.PartyMaxGlobal <= 0 {
		c.PartyMaxGlobal = 15
	}

	if c.FFmpegPath != "" && !filepath.IsAbs(c.FFmpegPath) {
		return fmt.Errorf("--ffmpeg-path must be an absolute path, got %q", c.FFmpegPath)
	}
	if c.FFprobePath != "" && !filepath.IsAbs(c.FFprobePath) {
		return fmt.Errorf("--ffprobe-path must be an absolute path, got %q", c.FFprobePath)
	}

	c.stationBySlug = make(map[string]Station, len(c.Stations))
	c.stationByMount = make(map[string]Station, len(c.Stations))

	for i := range c.Stations {
		st := &c.Stations[i]
		st.Slug = strings.TrimSpace(strings.ToLower(st.Slug))
		st.Name = strings.TrimSpace(st.Name)
		st.Description = strings.TrimSpace(st.Description)
		st.Mount = strings.TrimSpace(st.Mount)
		st.Badge = strings.TrimSpace(st.Badge)

		if !slugPattern.MatchString(st.Slug) {
			return fmt.Errorf("invalid station slug %q", st.Slug)
		}
		if st.Name == "" {
			return fmt.Errorf("station %q is missing name", st.Slug)
		}
		if st.Mount == "" {
			st.Mount = "/listen/" + st.Slug
		}
		if !strings.HasPrefix(st.Mount, "/") {
			return fmt.Errorf("station %q mount %q must start with '/'", st.Slug, st.Mount)
		}
		if _, exists := c.stationBySlug[st.Slug]; exists {
			return fmt.Errorf("duplicate station slug %q", st.Slug)
		}
		if _, exists := c.stationByMount[st.Mount]; exists {
			return fmt.Errorf("duplicate station mount %q", st.Mount)
		}
		c.stationBySlug[st.Slug] = *st
		c.stationByMount[st.Mount] = *st
	}

	c.allowedHostSet = make(map[string]struct{}, len(c.AllowedHosts))
	cleanedHosts := make([]string, 0, len(c.AllowedHosts))
	for _, raw := range c.AllowedHosts {
		h := normalizeHostName(raw)
		if h == "" {
			continue
		}
		if _, exists := c.allowedHostSet[h]; !exists {
			c.allowedHostSet[h] = struct{}{}
			cleanedHosts = append(cleanedHosts, h)
		}
	}
	c.AllowedHosts = cleanedHosts

	if !c.MockMode && len(c.AllowedHosts) == 0 {
		return errors.New("at least one allowed host must be configured via stations.json or --allowed-hosts")
	}

	return nil
}

// StationBySlug returns the configured Station for a slug.
func (c *Config) StationBySlug(slug string) (Station, bool) {
	st, ok := c.stationBySlug[strings.ToLower(strings.TrimSpace(slug))]
	return st, ok
}

// StationByMount returns the configured Station for an Icecast mount path.
func (c *Config) StationByMount(mount string) (Station, bool) {
	st, ok := c.stationByMount[strings.TrimSpace(mount)]
	return st, ok
}

// IsLocalhostName reports whether hostname is localhost, 127.0.0.1, or ::1.
func IsLocalhostName(host string) bool {
	h := normalizeHostName(host)
	return h == "localhost" || h == "127.0.0.1" || h == "::1"
}

// ValidateHost checks whether a request Host header is permitted by the allowlist
// (plus localhost/127.0.0.1/::1 when MockMode is enabled).
// It returns the canonical host (preserving port for localhost in MockMode) and
// the scheme ("https" in production, "http" for localhost in MockMode).
func (c *Config) ValidateHost(rawHost string) (canonicalHost string, scheme string, ok bool) {
	rawHost = strings.TrimSpace(rawHost)
	if rawHost == "" || strings.ContainsAny(rawHost, "/\\ \t\r\n@") {
		return "", "", false
	}

	hostname := rawHost
	port := ""
	if h, p, err := net.SplitHostPort(rawHost); err == nil {
		hostname = h
		port = p
		for _, r := range port {
			if r < '0' || r > '9' {
				return "", "", false
			}
		}
	} else {
		// Strip optional brackets around bare IPv6 host.
		hostname = strings.TrimPrefix(strings.TrimSuffix(rawHost, "]"), "[")
		if strings.Count(hostname, ":") == 1 {
			// Invalid host:port split.
			return "", "", false
		}
	}

	norm := strings.ToLower(strings.TrimSpace(hostname))
	if norm == "" {
		return "", "", false
	}

	if c.MockMode && IsLocalhostName(norm) {
		if port != "" {
			return net.JoinHostPort(norm, port), "http", true
		}
		if strings.Contains(norm, ":") {
			return "[" + norm + "]", "http", true
		}
		return norm, "http", true
	}

	if _, allowed := c.allowedHostSet[norm]; allowed {
		// Production playlists always emit explicit https://<allowed-host> without untrusted port injection.
		return norm, "https", true
	}

	return "", "", false
}

// ValidateOrigin checks whether an HTTP Origin header is permitted.
// In production, only https://<allowed-host> is accepted.
// In MockMode, http://localhost(:port), http://127.0.0.1(:port), and http://[::1](:port) are also accepted.
func (c *Config) ValidateOrigin(origin string) bool {
	origin = strings.TrimSpace(origin)
	if origin == "" {
		return false
	}
	u, err := url.Parse(origin)
	if err != nil || u.Host == "" || u.User != nil {
		return false
	}
	if u.Path != "" && u.Path != "/" {
		return false
	}
	if u.RawQuery != "" || u.Fragment != "" {
		return false
	}

	scheme := strings.ToLower(u.Scheme)
	host := strings.ToLower(u.Hostname())
	if host == "" {
		return false
	}

	if c.MockMode && IsLocalhostName(host) {
		return scheme == "http" || scheme == "https"
	}

	if _, allowed := c.allowedHostSet[host]; allowed {
		if c.MockMode {
			return scheme == "http" || scheme == "https"
		}
		port := u.Port()
		return scheme == "https" && (port == "" || port == "443")
	}
	return false
}

func normalizeHostName(raw string) string {
	s := strings.TrimSpace(raw)
	if s == "" {
		return ""
	}
	// Strip scheme if someone accidentally passed a URL.
	if strings.Contains(s, "://") {
		if u, err := url.Parse(s); err == nil && u.Hostname() != "" {
			return strings.ToLower(u.Hostname())
		}
	}
	if h, _, err := net.SplitHostPort(s); err == nil {
		s = h
	}
	s = strings.TrimPrefix(strings.TrimSuffix(s, "]"), "[")
	return strings.ToLower(strings.TrimSpace(s))
}

// ResolveSecret loads a secret token with systemd LoadCredential support.
// Precedence:
//  1. Explicit token file path (e.g. --internal-token-file / --admin-token-file)
//  2. $CREDENTIALS_DIRECTORY/<credName> (systemd LoadCredential)
//  3. Environment variable fallback (e.g. INTERNAL_API_TOKEN / ADMIN_TOKEN)
func ResolveSecret(explicitFile, credentialsDir, credName, envVarName string) (string, error) {
	if p := strings.TrimSpace(explicitFile); p != "" {
		raw, err := os.ReadFile(p)
		if err != nil {
			return "", fmt.Errorf("read token file %q: %w", p, err)
		}
		tok := strings.TrimSpace(string(raw))
		if tok == "" {
			return "", fmt.Errorf("token file %q is empty", p)
		}
		return tok, nil
	}

	if dir := strings.TrimSpace(credentialsDir); dir != "" && credName != "" {
		credPath := filepath.Join(dir, credName)
		raw, err := os.ReadFile(credPath)
		if err == nil {
			tok := strings.TrimSpace(string(raw))
			if tok == "" {
				return "", fmt.Errorf("credential file %q is empty", credPath)
			}
			return tok, nil
		}
		if !os.IsNotExist(err) {
			return "", fmt.Errorf("read credential %q: %w", credPath, err)
		}
	}

	return strings.TrimSpace(os.Getenv(envVarName)), nil
}
