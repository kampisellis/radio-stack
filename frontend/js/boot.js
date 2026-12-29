/* boot.js — synchronous anti-FOUC palette (default: groove) + mobile viewport init (strict CSP) */
(function () {
  var HEX_RE = /^#[0-9a-fA-F]{3,8}$/;
  var root = document.documentElement;

  var STATION_PALETTES = {
    riot: { accent: '#ff2a2a', bg: '#000000', menuBg: '#1a0000', menuText: '#ff2a2a' },
    fuzz: { accent: '#ff9e2c', bg: '#0a0500', menuBg: '#261400', menuText: '#ff9e2c' },
    pulse: { accent: '#8cff00', bg: '#000800', menuBg: '#8cff00', menuText: '#000000' },
    nocturne: { accent: '#ff66b2', bg: '#050014', menuBg: '#120030', menuText: '#ff66b2' },
    groove: { accent: '#f0d000', bg: '#000a06', menuBg: '#002414', menuText: '#f0d000' },
    asphalt: { accent: '#c76dff', bg: '#080012', menuBg: '#6a00b8', menuText: '#ffffff' },
    chilly: { accent: '#24b8b8', bg: '#000a0c', menuBg: '#003b44', menuText: '#6ff2ea' },
  };

  function applyPalette(theme) {
    if (!theme || typeof theme !== 'object') return;
    if (typeof theme.accent === 'string' && HEX_RE.test(theme.accent)) {
      root.style.setProperty('--theme-color', theme.accent);
    }
    if (typeof theme.bg === 'string' && HEX_RE.test(theme.bg)) {
      root.style.setProperty('--bg-color', theme.bg);
      var metaTheme = document.querySelector('meta[name="theme-color"]');
      if (metaTheme) {
        metaTheme.setAttribute('content', theme.bg);
      }
    }
    if (typeof theme.menuBg === 'string' && HEX_RE.test(theme.menuBg)) {
      root.style.setProperty('--menu-bg', theme.menuBg);
    }
    if (typeof theme.menuText === 'string' && HEX_RE.test(theme.menuText)) {
      root.style.setProperty('--menu-text', theme.menuText);
    }
  }

  var applied = false;
  try {
    // URL deep-link (?party=<slug> or ?station=<slug>) takes priority for zero-FOUC first frame
    var params = new URLSearchParams(window.location.search);
    var urlSlug = (params.get('party') || params.get('station') || '').trim().toLowerCase();
    if (urlSlug && Object.prototype.hasOwnProperty.call(STATION_PALETTES, urlSlug)) {
      applyPalette(STATION_PALETTES[urlSlug]);
      applied = true;
    }
  } catch (_) {
    // Ignore URL parsing issues
  }

  if (!applied) {
    try {
      var raw = window.localStorage.getItem('radio_theme_v1');
      if (raw) {
        var saved = JSON.parse(raw);
        if (saved && typeof saved === 'object') {
          applyPalette(saved);
          applied = true;
        }
      }
    } catch (_) {
      // Ignore storage errors (private mode / blocked storage)
    }
  }

  if (!applied) {
    // First-time visitor default station: groove (zero FOUC)
    applyPalette(STATION_PALETTES.groove);
  }

  if (window.innerWidth <= 768) {
    root.classList.add('mobile-init');
  }
})();
