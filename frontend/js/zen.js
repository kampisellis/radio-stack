/* zen.js — idle auto-fade controller wired to settings (2–300s, default 30s, off on touch) */

export function createZenController({ isBlocked }) {
  let enabled = false;
  let delaySec = 30;
  let timer = null;
  let zenActive = false;
  let manualLockUntilMs = 0;

  function clearTimer() {
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
  }

  function exitZen() {
    if (zenActive) {
      zenActive = false;
      document.body.classList.remove('zen-active');
    }
  }

  function enterZenNow() {
    clearTimer();
    zenActive = true;
    manualLockUntilMs = performance.now() + 380;
    document.body.classList.add('zen-active');
  }

  function toggleNow() {
    if (zenActive) {
      manualLockUntilMs = 0;
      exitZen();
      if (enabled) armTimer();
      return false;
    }
    if (isBlocked && isBlocked()) return false;
    enterZenNow();
    return true;
  }

  function canEnterZen() {
    if (!enabled || document.hidden) return false;
    const active = document.activeElement;
    if (active) {
      const tag = active.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || active.isContentEditable) {
        return false;
      }
    }
    if (isBlocked && isBlocked()) return false;
    return true;
  }

  function armTimer() {
    clearTimer();
    if (!enabled) return;
    const ms = Math.max(2, Math.min(300, Math.round(Number(delaySec) || 30))) * 1000;
    timer = window.setTimeout(() => {
      timer = null;
      if (canEnterZen()) {
        zenActive = true;
        document.body.classList.add('zen-active');
      } else if (enabled) {
        // Re-check after a short interval if blocked (e.g. user finished typing or closed modal)
        armTimer();
      }
    }, ms);
  }

  function handleActivity() {
    if (zenActive && performance.now() < manualLockUntilMs) {
      return;
    }
    exitZen();
    if (enabled) {
      armTimer();
    }
  }

  const activityEvents = ['mousemove', 'mousedown', 'pointerdown', 'keydown', 'wheel', 'touchstart'];
  for (const evName of activityEvents) {
    window.addEventListener(evName, handleActivity, { passive: true });
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      clearTimer();
      exitZen();
    } else if (enabled) {
      armTimer();
    }
  });

  return {
    applySettings(s) {
      if (!s || typeof s !== 'object') return;
      enabled = Boolean(s.zenMode);
      delaySec = Math.max(2, Math.min(300, Math.round(Number(s.zenDelay) || 30)));
      if (!enabled) {
        clearTimer();
        exitZen();
      } else {
        exitZen();
        armTimer();
      }
    },
    wake: handleActivity,
    toggleNow,
    exitZen,
    isActive: () => zenActive,
  };
}
