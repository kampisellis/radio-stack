/* zen.js — idle auto-fade controller wired to settings (2–300s, default 16s, off on touch) */

export function createZenController({ isBlocked }) {
  let enabled = false;
  let delaySec = 16;
  let timer = null;
  let zenActive = false;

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
    const ms = Math.max(2, Math.min(300, Math.round(Number(delaySec) || 16))) * 1000;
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
      delaySec = Math.max(2, Math.min(300, Math.round(Number(s.zenDelay) || 16)));
      if (!enabled) {
        clearTimer();
        exitZen();
      } else {
        exitZen();
        armTimer();
      }
    },
    wake: handleActivity,
    isActive: () => zenActive,
  };
}
