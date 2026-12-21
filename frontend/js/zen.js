/* zen.js — idle auto-fade controller with pre-Zen uncanny text drift & slow return
 * (default 60s: 0-15s untouched, 15-35s ~20s drift, 35-50s tilted hold, 50-60s 10s Zen fade-out;
 *  wake: ~1.05s panels fade-in, ~10s letter return, unwrap at 11s; 0=OFF; enabled by default on desktop & touch) */

const DEFAULT_DELAY_SEC = 60;
// Letter return transitions in zen.css max out at ~10.58s (10.2s + 0.38s stagger) -> unwrap safely after.
const UNWRAP_AFTER_MS = 11000;
// Must match zen.css `body.zen-active ... { transition: opacity 10s ease-in-out }`.
const ZEN_FADE_OUT_MS = 10000;
const WAKE_CLICK_TTL_MS = 450;
const MAX_DRIFT_CHARS = 400;
const DRIFT_VARIANTS = 16;

function computePhaseTimingsMs(totalDelaySec) {
  const totalMs = Math.max(2, Math.min(300, Math.round(totalDelaySec))) * 1000;
  // Default 60s -> drift starts at 15s (1/4; ~20s tilt reaches final angles ~35s), Zen fade-out starts
  // at 50s so the 10s opacity fade completes exactly at zenDelay (60s).
  // Custom values: drift stays proportional (1/4) and the fade is anchored to end at zenDelay, with
  // safe 1s floors (e.g. 30s -> 7.5s/20s, 120s -> 30s/110s, 10s -> 2.5s/3.5s, 2s -> 1s/2s).
  const driftStartMs = Math.max(1000, Math.min(totalMs - 1000, Math.round(totalMs / 4)));
  const fadeStartMs = Math.min(totalMs, Math.max(driftStartMs + 1000, totalMs - ZEN_FADE_OUT_MS));
  return {
    totalMs,
    driftStartMs,
    fadeStartMs,
    phase2DelayMs: fadeStartMs - driftStartMs,
  };
}

const SKIP_TAGS = new Set([
  'INPUT',
  'TEXTAREA',
  'SELECT',
  'OPTION',
  'SVG',
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'CANVAS',
  'PRE',
]);

const SKIP_IDS = new Set([
  'about-page',
  'about-modal',
  'report-modal',
  'dev-menu',
  'cover-lightbox',
  'splash-screen',
  'party-sync-panel',
  'channel-dropdown',
  'kaomoji-picker',
  'chat-inputs',
  'title-card',
]);

export function createZenController({ isBlocked }) {
  let enabled = false;
  let delaySec = DEFAULT_DELAY_SEC;
  let idleTimer = null;
  let phase2Timer = null;
  let unwrapTimer = null;
  let driftRaf1 = null;
  let driftRaf2 = null;
  let driftActive = false;
  let zenActive = false;
  let isWrapped = false;
  let manualLockUntilMs = 0;
  let wakeClickUntilMs = 0;
  let driftSeed = 0;

  function prefersReducedMotion() {
    return (
      typeof window.matchMedia === 'function' &&
      window.matchMedia('(prefers-reduced-motion: reduce)').matches
    );
  }

  function cancelDriftFrames() {
    if (driftRaf1 !== null) {
      window.cancelAnimationFrame(driftRaf1);
      driftRaf1 = null;
    }
    if (driftRaf2 !== null) {
      window.cancelAnimationFrame(driftRaf2);
      driftRaf2 = null;
    }
  }

  function clearIdleTimer() {
    if (idleTimer !== null) {
      window.clearTimeout(idleTimer);
      idleTimer = null;
    }
  }

  function clearPhase2Timer() {
    if (phase2Timer !== null) {
      window.clearTimeout(phase2Timer);
      phase2Timer = null;
    }
  }

  function clearUnwrapTimer() {
    if (unwrapTimer !== null) {
      window.clearTimeout(unwrapTimer);
      unwrapTimer = null;
    }
  }

  function isElementVisible(el, clipRect) {
    if (!el || el.hidden) return false;
    if (el.id && SKIP_IDS.has(el.id)) return false;
    if (SKIP_TAGS.has(el.tagName)) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return false;
    if (clipRect) {
      if (
        rect.bottom <= clipRect.top ||
        rect.top >= clipRect.bottom ||
        rect.right <= clipRect.left ||
        rect.left >= clipRect.right
      ) {
        return false;
      }
    }
    return true;
  }

  function shouldSkipNodeParent(parent) {
    if (!parent || !(parent instanceof Element)) return true;
    if (parent.classList.contains('drift-ch') || parent.classList.contains('drift-w')) return true;
    if (parent.closest('#about-page, #about-modal, #report-modal, #dev-menu, #cover-lightbox, #splash-screen, #chat-inputs, svg')) {
      return true;
    }
    if (SKIP_TAGS.has(parent.tagName) || (parent.id && SKIP_IDS.has(parent.id))) return true;
    const style = window.getComputedStyle(parent);
    if (style.display === 'none' || style.visibility === 'hidden') return true;
    // Never split direct text children of flex/grid containers (each span would become a flex item)
    if (style.display.includes('flex') || style.display.includes('grid')) return true;
    return false;
  }

  function wrapTextNode(textNode, budgetState) {
    if (budgetState.used >= budgetState.limit) return;
    const raw = textNode.nodeValue;
    if (!raw || !/\S/.test(raw)) return;
    const parent = textNode.parentNode;
    if (shouldSkipNodeParent(parent)) return;

    const tokens = raw.split(/(\s+)/);
    const frag = document.createDocumentFragment();
    let wrappedAny = false;

    for (let t = 0; t < tokens.length; t++) {
      const tok = tokens[t];
      if (!tok) continue;
      if (/^\s+$/.test(tok) || budgetState.used >= budgetState.limit) {
        frag.appendChild(document.createTextNode(tok));
        continue;
      }

      const chars = Array.from(tok);
      const remaining = budgetState.limit - budgetState.used;
      if (remaining <= 0) {
        frag.appendChild(document.createTextNode(tok));
        continue;
      }

      // Wrap intact normal-length words inside .drift-w (white-space: nowrap) so inline-block
      // boundaries never introduce mid-word line-wrapping shifts.
      const wrapWord = chars.length >= 2 && chars.length <= 22 && chars.length <= remaining;
      const container = wrapWord ? document.createElement('span') : frag;
      if (wrapWord) {
        container.className = 'drift-w';
      }

      for (let i = 0; i < chars.length; i++) {
        if (budgetState.used >= budgetState.limit) {
          container.appendChild(document.createTextNode(chars.slice(i).join('')));
          break;
        }
        const span = document.createElement('span');
        const idx = (budgetState.seq * 7 + (budgetState.seq >> 2) * 3 + driftSeed) & (DRIFT_VARIANTS - 1);
        span.className = `drift-ch dc-${idx}`;
        span.textContent = chars[i];
        container.appendChild(span);
        budgetState.used += 1;
        budgetState.seq += 1;
        wrappedAny = true;
      }

      if (wrapWord) {
        frag.appendChild(container);
      }
    }

    if (wrappedAny && textNode.parentNode) {
      textNode.parentNode.replaceChild(frag, textNode);
    }
  }

  function collectAndWrapRoot(root, budgetState, clipRect) {
    if (!root || budgetState.used >= budgetState.limit) return;
    if (!isElementVisible(root, clipRect)) return;

    const textNodes = [];
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (!node.nodeValue || !/\S/.test(node.nodeValue)) {
          return NodeFilter.FILTER_REJECT;
        }
        const p = node.parentNode;
        if (!p || !(p instanceof Element)) return NodeFilter.FILTER_REJECT;
        if (p.classList.contains('drift-ch') || p.classList.contains('drift-w')) {
          return NodeFilter.FILTER_REJECT;
        }
        if (SKIP_TAGS.has(p.tagName) || (p.id && SKIP_IDS.has(p.id))) {
          return NodeFilter.FILTER_REJECT;
        }
        return NodeFilter.FILTER_ACCEPT;
      },
    });

    let cur = walker.nextNode();
    while (cur) {
      const parentEl = cur.parentElement;
      if (parentEl && isElementVisible(parentEl, clipRect)) {
        textNodes.push(cur);
      }
      cur = walker.nextNode();
    }

    for (let i = 0; i < textNodes.length && budgetState.used < budgetState.limit; i++) {
      wrapTextNode(textNodes[i], budgetState);
    }
  }

  function wrapVisibleScrollList(listEl, maxListChars, budgetState, { fromBottom = false } = {}) {
    if (!listEl || budgetState.used >= budgetState.limit) return;
    if (!isElementVisible(listEl, null)) return;
    const clipRect = listEl.getBoundingClientRect();
    const listCap = Math.min(budgetState.limit, budgetState.used + maxListChars);
    const subBudget = {
      used: budgetState.used,
      limit: listCap,
      seq: budgetState.seq,
    };

    const children = Array.from(listEl.children);
    if (fromBottom) {
      for (let i = children.length - 1; i >= 0 && subBudget.used < subBudget.limit; i--) {
        collectAndWrapRoot(children[i], subBudget, clipRect);
      }
    } else {
      for (let i = 0; i < children.length && subBudget.used < subBudget.limit; i++) {
        collectAndWrapRoot(children[i], subBudget, clipRect);
      }
    }

    budgetState.used = subBudget.used;
    budgetState.seq = subBudget.seq;
  }

  function wrapVisibleText() {
    if (isWrapped) return;
    driftSeed = (driftSeed + 5) & (DRIFT_VARIANTS - 1);
    const budgetState = { used: 0, limit: MAX_DRIFT_CHARS, seq: 0 };

    // Priority 1: Always-visible chrome (station label, top buttons, panel titles, listeners, trackbar title)
    const primaryRoots = [
      document.getElementById('current-channel-name'),
      document.getElementById('top-actions'),
      ...Array.from(document.querySelectorAll('#panels-wrapper .panel-title')),
      document.getElementById('bottom-status-bar'),
      document.getElementById('track-info'),
    ];
    for (const root of primaryRoots) {
      if (root && budgetState.used < budgetState.limit) {
        collectAndWrapRoot(root, budgetState, null);
      }
    }

    // Priority 2: Visible entries inside scrollable RECENTLY_PLAYED, CHAT & <3_TRACKS panels
    wrapVisibleScrollList(document.getElementById('history-list'), 100, budgetState, { fromBottom: false });
    wrapVisibleScrollList(document.getElementById('chat-messages'), 100, budgetState, { fromBottom: true });
    wrapVisibleScrollList(document.getElementById('hearts-messages'), 80, budgetState, { fromBottom: false });

    isWrapped = budgetState.used > 0;
  }

  function unwrapAll() {
    clearUnwrapTimer();
    const touchedParents = new Set();

    const charSpans = document.querySelectorAll('.drift-ch');
    for (let i = 0; i < charSpans.length; i++) {
      const span = charSpans[i];
      const parent = span.parentNode;
      if (parent) {
        parent.replaceChild(document.createTextNode(span.textContent || ''), span);
        touchedParents.add(parent);
      }
    }

    const wordSpans = document.querySelectorAll('.drift-w');
    for (let i = 0; i < wordSpans.length; i++) {
      const wSpan = wordSpans[i];
      const parent = wSpan.parentNode;
      if (parent) {
        while (wSpan.firstChild) {
          parent.insertBefore(wSpan.firstChild, wSpan);
        }
        parent.removeChild(wSpan);
        touchedParents.add(parent);
      }
    }

    for (const parent of touchedParents) {
      if (parent && parent.isConnected && typeof parent.normalize === 'function') {
        parent.normalize();
      }
    }

    isWrapped = false;
  }

  function scheduleUnwrap() {
    if (!isWrapped) return;
    if (unwrapTimer !== null) return;
    unwrapTimer = window.setTimeout(() => {
      unwrapTimer = null;
      if (!driftActive && !zenActive) {
        unwrapAll();
      }
    }, UNWRAP_AFTER_MS);
  }

  function exitZen({ immediateUnwrap = false } = {}) {
    clearPhase2Timer();
    cancelDriftFrames();
    wakeClickUntilMs = 0;

    if (zenActive) {
      zenActive = false;
      document.body.classList.remove('zen-active');
    }

    if (driftActive) {
      const hadDriftClass = document.body.classList.contains('zen-drift');
      driftActive = false;
      document.body.classList.remove('zen-drift');
      if (immediateUnwrap || !hadDriftClass) {
        unwrapAll();
      } else {
        scheduleUnwrap();
      }
    } else if (immediateUnwrap && isWrapped) {
      unwrapAll();
    }
  }

  function enterZenNow() {
    clearIdleTimer();
    clearPhase2Timer();
    cancelDriftFrames();
    zenActive = true;
    manualLockUntilMs = performance.now() + 380;
    document.body.classList.add('zen-active');
  }

  function toggleNow() {
    if (zenActive) {
      manualLockUntilMs = 0;
      exitZen();
      if (enabled && delaySec > 0) armTimer();
      return false;
    }
    if (isBlocked && isBlocked()) return false;
    enterZenNow();
    return true;
  }

  function canEnterZen() {
    if (!enabled || delaySec <= 0 || document.hidden) return false;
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

  function enterZenPhase2() {
    if (canEnterZen()) {
      zenActive = true;
      document.body.classList.add('zen-active');
    } else {
      exitZen();
      if (enabled && delaySec > 0) armTimer();
    }
  }

  function startPhase1Drift(phase2DelayMs) {
    if (!canEnterZen()) {
      if (enabled && delaySec > 0) armTimer();
      return;
    }

    // Respect prefers-reduced-motion: skip uncanny character drift and fade cleanly to Zen at full delaySec
    if (prefersReducedMotion()) {
      clearPhase2Timer();
      phase2Timer = window.setTimeout(() => {
        phase2Timer = null;
        enterZenPhase2();
      }, phase2DelayMs);
      return;
    }

    clearUnwrapTimer();
    clearPhase2Timer();
    cancelDriftFrames();

    const wasAlreadyWrapped = isWrapped && document.querySelector('.drift-ch') !== null;
    if (!wasAlreadyWrapped) {
      isWrapped = false;
      wrapVisibleText();
    }

    driftActive = true;

    if (wasAlreadyWrapped) {
      document.body.classList.add('zen-drift');
    } else {
      // Double-rAF commits initial 0deg/0px inline-block layout before applying zen-drift,
      // guaranteeing 0 layout shift and smooth GPU transition from 0.
      driftRaf1 = window.requestAnimationFrame(() => {
        driftRaf1 = null;
        driftRaf2 = window.requestAnimationFrame(() => {
          driftRaf2 = null;
          if (!driftActive || zenActive) return;
          if (!canEnterZen()) {
            exitZen({ immediateUnwrap: true });
            if (enabled && delaySec > 0) armTimer();
            return;
          }
          document.body.classList.add('zen-drift');
        });
      });
    }

    // Phase 2: after ~20s drift + ~15s tilted hold (50s total on default 60s), fade slowly (10s) into Zen Mode
    phase2Timer = window.setTimeout(() => {
      phase2Timer = null;
      if (!driftActive) return;
      enterZenPhase2();
    }, phase2DelayMs);
  }

  function armTimer() {
    clearIdleTimer();
    if (!enabled || delaySec <= 0) return;
    const { fadeStartMs, driftStartMs, phase2DelayMs } = computePhaseTimingsMs(delaySec);
    if (prefersReducedMotion()) {
      // No letter drift: UI stays untouched, then the same 10s fade completes at zenDelay.
      idleTimer = window.setTimeout(() => {
        idleTimer = null;
        enterZenPhase2();
      }, fadeStartMs);
      return;
    }
    idleTimer = window.setTimeout(() => {
      idleTimer = null;
      startPhase1Drift(phase2DelayMs);
    }, driftStartMs);
  }

  function isZenShortcutEvent(ev) {
    if (!ev || ev.type !== 'keydown') return false;
    if (ev.ctrlKey || ev.metaKey || ev.altKey || ev.repeat) return false;
    if ((ev.key || '').toLowerCase() !== 'z') return false;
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

  function consumeWakeClick() {
    if (wakeClickUntilMs > 0) {
      const active = performance.now() <= wakeClickUntilMs;
      wakeClickUntilMs = 0;
      if (active) return true;
    }
    if (zenActive || driftActive) {
      if (zenActive && performance.now() < manualLockUntilMs) {
        return true;
      }
      exitZen();
      if (enabled && delaySec > 0) {
        armTimer();
      }
      return true;
    }
    return false;
  }

  function handleActivity(ev) {
    if (isZenShortcutEvent(ev)) {
      return;
    }
    if (zenActive && performance.now() < manualLockUntilMs) {
      return;
    }
    const wasZenOrDrift = zenActive || driftActive;
    const isPressEvent = Boolean(
      ev && (ev.type === 'touchstart' || ev.type === 'pointerdown' || ev.type === 'mousedown'),
    );
    if (wasZenOrDrift) {
      exitZen();
      if (isPressEvent) {
        wakeClickUntilMs = performance.now() + WAKE_CLICK_TTL_MS;
      }
    } else {
      clearPhase2Timer();
      cancelDriftFrames();
    }
    if (enabled && delaySec > 0) {
      armTimer();
    }
  }

  const activityEvents = ['mousemove', 'mousedown', 'pointerdown', 'keydown', 'wheel', 'touchstart'];
  for (const evName of activityEvents) {
    window.addEventListener(evName, handleActivity, { passive: true });
  }

  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      clearIdleTimer();
      exitZen({ immediateUnwrap: true });
    } else if (enabled && delaySec > 0) {
      armTimer();
    }
  });

  return {
    applySettings(s) {
      if (!s || typeof s !== 'object') return;
      enabled = Boolean(s.zenMode);
      const rawDelay = Number(s.zenDelay);
      if (Number.isFinite(rawDelay) && rawDelay <= 0) {
        delaySec = 0;
      } else {
        delaySec = Math.max(2, Math.min(300, Math.round(Number.isFinite(rawDelay) ? rawDelay : DEFAULT_DELAY_SEC)));
      }
      if (!enabled || delaySec <= 0) {
        clearIdleTimer();
        exitZen();
      } else {
        exitZen();
        armTimer();
      }
    },
    wake: handleActivity,
    consumeWakeClick,
    toggleNow,
    exitZen,
    isActive: () => zenActive,
    isDrift: () => driftActive,
  };
}
