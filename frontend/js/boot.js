/* boot.js — synchronous anti-FOUC palette + mobile viewport init (strict CSP) */
(function () {
  var HEX_RE = /^#[0-9a-fA-F]{3,8}$/;
  var root = document.documentElement;

  try {
    var raw = window.localStorage.getItem('radio_theme_v1');
    if (raw) {
      var theme = JSON.parse(raw);
      if (theme && typeof theme === 'object') {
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
    }
  } catch (_) {
    // Ignore storage errors (private mode / blocked storage)
  }

  if (window.innerWidth <= 768) {
    root.classList.add('mobile-init');
  }
})();
