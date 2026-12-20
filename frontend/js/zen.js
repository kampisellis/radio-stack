/* zen.js — idle auto-fade controller with pre-Zen uncanny text drift & magnetic return (2-300s, default 30s, off on touch) */

const DRIFT_DURATION_MS = 7500;
const UNWRAP_AFTER_MS = 3900;
const MAX_DRIFT_CHARS = 400;
const DRIFT_VARIANTS = 16;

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
  let delaySec = 30;
  let idleTimer = null;
  let phase2Timer = null;
  let unwrapTimer = null;
  let driftRaf1 = null;
  let driftRaf2 = null;
  let driftActive = false;
  let zenActive = false;
  let isWrapped = false;
  let manualLockUntilMs = 0;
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

  function startPhase1Drift() {
    if (!canEnterZen()) {
      if (enabled && delaySec > 0) armTimer();
      return;
    }

    // Respect prefers-reduced-motion: skip uncanny character drift and fade cleanly to Zen
    if (prefersReducedMotion()) {
      zenActive = true;
      document.body.classList.add('zen-active');
      return;
    }

    clearUnwrapTimer();
    clearPhase2Timer();
    cancelDriftFrames();

    const wasAlreadyWrapped = isWrapped;
    if (!wasAlreadyWrapped) {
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

    // Phase 2: transition smoothly into Zen fade-out after ~7.5s of subtle drift
    phase2Timer = window.setTimeout(() => {
      phase2Timer = null;
      if (!driftActive) return;
      if (canEnterZen()) {
        zenActive = true;
        document.body.classList.add('zen-active');
      } else {
        exitZen();
        if (enabled && delaySec > 0) armTimer();
      }
    }, DRIFT_DURATION_MS);
  }

  function armTimer() {
    clearIdleTimer();
    if (!enabled || delaySec <= 0) return;
    const ms = Math.max(2, Math.min(300, Math.round(delaySec))) * 1000;
    idleTimer = window.setTimeout(() => {
      idleTimer = null;
      startPhase1Drift();
    }, ms);
  }

  function handleActivity() {
    if (zenActive && performance.now() < manualLockUntilMs) {
      return;
    }
    exitZen();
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
        delaySec = Math.max(2, Math.min(300, Math.round(Number.isFinite(rawDelay) ? rawDelay : 30)));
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
    toggleNow,
    exitZen,
    isActive: () => zenActive,
    isDrift: () => driftActive,
  };
}
