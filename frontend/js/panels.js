/* panels.js — collapsible RECENTLY_PLAYED, CHAT (+ kaomoji picker), <3_TRACKS, and Album Cover */

import {
  state,
  getCurrentStation,
  formatTimeHHMM,
  formatTrackShort,
  normalizeTrackParts,
  postChat,
  appendChatMessage,
} from './state.js';

const USERNAME_KEY = 'radio_username_v1';

export function getSavedUsername() {
  try {
    return window.localStorage.getItem(USERNAME_KEY) || '';
  } catch (_) {
    return '';
  }
}

export function saveUsername(name) {
  try {
    window.localStorage.setItem(USERNAME_KEY, name);
  } catch (_) {
    // Ignore
  }
}

export function initPanels({ onFeedback }) {
  const historyContainer = document.getElementById('history-container');
  const historyList = document.getElementById('history-list');

  const chatContainer = document.getElementById('chat-container');
  const chatMessages = document.getElementById('chat-messages');
  const chatUnreadBadge = document.getElementById('chat-unread-badge');
  const chatFeedback = document.getElementById('chat-feedback');
  const chatForm = document.getElementById('chat-inputs');
  const chatUsername = document.getElementById('chat-username');
  const chatInput = document.getElementById('chat-input');
  const chatKaomojiBtn = document.getElementById('chat-kaomoji');
  const kaomojiPicker = document.getElementById('kaomoji-picker');
  const kaomojiGrid = document.getElementById('kaomoji-grid');

  const heartsContainer = document.getElementById('hearts-container');
  const heartsMessages = document.getElementById('hearts-messages');

  const coverContainer = document.getElementById('cover-container');
  const coverArt = document.getElementById('cover-art');
  const coverPlaceholder = document.getElementById('cover-placeholder');
  const coverPlaceholderSlug = document.getElementById('cover-placeholder-slug');
  const coverLightbox = document.getElementById('cover-lightbox');
  const coverLightboxImg = document.getElementById('cover-lightbox-img');
  const coverLightboxStation = document.getElementById('cover-lightbox-station');
  const coverLightboxCaption = document.getElementById('cover-lightbox-caption');
  const coverLightboxClose = document.getElementById('cover-lightbox-close');

  let chatFeedbackTimer = null;
  let coverCloseTimer = null;
  let kaomojisLoaded = false;
  let chatUnreadCount = 0;

  function isChatCollapsedOrHidden() {
    if (!chatContainer) return true;
    return chatContainer.hidden || chatContainer.classList.contains('collapsed');
  }

  function renderChatUnread() {
    if (!chatUnreadBadge) return;
    if (chatUnreadCount > 0 && isChatCollapsedOrHidden()) {
      chatUnreadBadge.textContent = '(*)';
      chatUnreadBadge.title = `${chatUnreadCount} unread chat message(s)`;
      chatUnreadBadge.hidden = false;
    } else {
      chatUnreadBadge.hidden = true;
    }
  }

  function clearChatUnread() {
    chatUnreadCount = 0;
    renderChatUnread();
  }

  function scrollChatToBottom() {
    if (!chatMessages) return;
    chatMessages.scrollTop = chatMessages.scrollHeight;
    window.requestAnimationFrame(() => {
      if (!chatMessages) return;
      chatMessages.scrollTop = chatMessages.scrollHeight;
      window.requestAnimationFrame(() => {
        if (!chatMessages) return;
        chatMessages.scrollTop = chatMessages.scrollHeight;
      });
    });
  }

  function scrollHistoryToTop() {
    if (!historyList) return;
    historyList.scrollTop = 0;
    window.requestAnimationFrame(() => {
      if (historyList) historyList.scrollTop = 0;
    });
  }

  // Apply mobile auto-collapse into real .collapsed classes and drop pre-paint boot class
  const panels = document.querySelectorAll('#panels-wrapper .panel');
  const startCollapsed = window.innerWidth <= 768;
  panels.forEach((panel) => {
    const collapseBtn = panel.querySelector('.collapse-btn');
    const expandBtn = panel.querySelector('.expand-btn');
    const panelKey = panel.dataset.panel || '';

    if (startCollapsed) {
      panel.classList.add('collapsed');
      if (collapseBtn) {
        collapseBtn.textContent = '+';
        collapseBtn.setAttribute('aria-expanded', 'false');
      }
    }

    if (collapseBtn) {
      collapseBtn.addEventListener('click', () => {
        const collapsed = panel.classList.toggle('collapsed');
        collapseBtn.textContent = collapsed ? '+' : '-';
        collapseBtn.setAttribute('aria-expanded', String(!collapsed));
        if (!collapsed) {
          if (panelKey === 'chat') {
            clearChatUnread();
            scrollChatToBottom();
          } else if (panelKey === 'history') {
            scrollHistoryToTop();
          }
        }
      });
    }

    if (expandBtn) {
      expandBtn.addEventListener('click', () => {
        if (panel.classList.contains('collapsed')) {
          panel.classList.remove('collapsed');
          if (collapseBtn) {
            collapseBtn.textContent = '-';
            collapseBtn.setAttribute('aria-expanded', 'true');
          }
        }
        panel.classList.toggle('expanded');
        if (panelKey === 'chat') {
          clearChatUnread();
          scrollChatToBottom();
        } else if (panelKey === 'history') {
          scrollHistoryToTop();
        }
      });
    }
  });
  document.documentElement.classList.remove('mobile-init');

  // Restore saved username
  const savedUser = getSavedUsername();
  if (savedUser && chatUsername) {
    chatUsername.value = savedUser;
  }
  if (chatUsername) {
    chatUsername.addEventListener('input', () => {
      saveUsername(chatUsername.value.trim());
    });
  }

  function showChatFeedback(text) {
    if (!chatFeedback) return;
    chatFeedback.textContent = text;
    chatFeedback.hidden = false;
    if (chatFeedbackTimer !== null) window.clearTimeout(chatFeedbackTimer);
    chatFeedbackTimer = window.setTimeout(() => {
      chatFeedback.hidden = true;
      chatFeedbackTimer = null;
    }, 4000);
    if (onFeedback) onFeedback(text);
  }

  // Kaomoji picker
  async function loadKaomojis() {
    if (kaomojisLoaded || !kaomojiGrid) return;
    kaomojisLoaded = true;
    try {
      const res = await fetch('data/kaomojis.txt', { cache: 'default' });
      if (!res.ok) return;
      const raw = await res.text();
      const lines = raw
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);

      const frag = document.createDocumentFragment();
      for (const emo of lines) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'kaomoji-btn notranslate';
        btn.setAttribute('translate', 'no');
        btn.textContent = emo;
        btn.addEventListener('click', () => {
          insertAtCursor(chatInput, emo);
          toggleKaomojiPicker(false);
          chatInput.focus();
        });
        frag.appendChild(btn);
      }
      kaomojiGrid.replaceChildren(frag);
    } catch (_) {
      kaomojisLoaded = false;
    }
  }

  function insertAtCursor(input, text) {
    if (!input) return;
    const start = typeof input.selectionStart === 'number' ? input.selectionStart : input.value.length;
    const end = typeof input.selectionEnd === 'number' ? input.selectionEnd : input.value.length;
    const before = input.value.slice(0, start);
    const after = input.value.slice(end);
    const spacer = before && !before.endsWith(' ') ? ' ' : '';
    const next = (before + spacer + text + ' ' + after).slice(0, 280);
    input.value = next;
    const pos = Math.min(next.length, before.length + spacer.length + text.length + 1);
    input.setSelectionRange(pos, pos);
  }

  function toggleKaomojiPicker(force) {
    if (!kaomojiPicker || !chatKaomojiBtn) return;
    const open = typeof force === 'boolean' ? force : kaomojiPicker.hidden;
    kaomojiPicker.hidden = !open;
    chatKaomojiBtn.setAttribute('aria-expanded', String(open));
    if (open) {
      loadKaomojis();
    }
  }

  if (chatKaomojiBtn) {
    chatKaomojiBtn.addEventListener('click', () => toggleKaomojiPicker());
  }

  // Chat submit
  if (chatForm) {
    chatForm.addEventListener('submit', async (ev) => {
      ev.preventDefault();
      const username = (chatUsername.value || '').trim() || 'anon';
      const message = (chatInput.value || '').trim();
      if (!message) return;

      saveUsername(username);
      if (!chatUsername.value.trim()) {
        chatUsername.value = username;
      }

      chatInput.disabled = true;
      try {
        const created = await postChat({
          username,
          message,
          station: state.currentSlug || '',
        });
        chatInput.value = '';
        toggleKaomojiPicker(false);
        if (appendChatMessage(created)) {
          appendChatDOM(created, true);
        }
      } catch (err) {
        showChatFeedback(err.message || 'Could not send message');
      } finally {
        chatInput.disabled = false;
        chatInput.focus();
      }
    });
  }

  function buildChatRow(msg) {
    const row = document.createElement('div');
    row.className = 'chat-entry';
    row.dataset.chatId = String(msg.id);

    const timeSpan = document.createElement('span');
    timeSpan.className = 'entry-time';
    timeSpan.textContent = `[${formatTimeHHMM(msg.created_at)}]`;

    const userSpan = document.createElement('span');
    userSpan.className = 'entry-user';
    userSpan.textContent = `[${msg.username || 'anon'}]`;

    const msgSpan = document.createElement('span');
    msgSpan.className = 'entry-text';
    msgSpan.textContent = msg.message || '';

    row.append(timeSpan, userSpan, msgSpan);
    return row;
  }

  function renderChat() {
    if (!chatMessages) return;
    const frag = document.createDocumentFragment();
    if (state.chat.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'muted-entry';
      empty.textContent = 'No messages yet.';
      frag.appendChild(empty);
    } else {
      for (const msg of state.chat) {
        frag.appendChild(buildChatRow(msg));
      }
    }
    chatMessages.replaceChildren(frag);
    scrollChatToBottom();
  }

  function appendChatDOM(msg, forceScroll = false) {
    if (!chatMessages) return;
    const muted = chatMessages.querySelector('.muted-entry');
    if (muted) muted.remove();

    const hiddenOrCollapsed = isChatCollapsedOrHidden();
    const nearBottom = hiddenOrCollapsed || chatMessages.scrollHeight - chatMessages.scrollTop - chatMessages.clientHeight < 64;
    chatMessages.appendChild(buildChatRow(msg));
    while (chatMessages.children.length > 200) {
      chatMessages.firstElementChild.remove();
    }
    if (hiddenOrCollapsed && !forceScroll) {
      chatUnreadCount += 1;
      renderChatUnread();
    } else if (forceScroll || nearBottom) {
      scrollChatToBottom();
    }
  }

  function removeChatDOM(id) {
    if (!chatMessages) return;
    const el = chatMessages.querySelector(`[data-chat-id="${CSS.escape(String(id))}"]`);
    if (el) el.remove();
    if (chatMessages.children.length === 0) {
      renderChat();
    }
  }

  function buildHeartRow(item) {
    const row = document.createElement('div');
    row.className = 'heart-entry';
    row.dataset.heartId = String(item.id);

    const timeSpan = document.createElement('span');
    timeSpan.className = 'entry-time';
    timeSpan.textContent = `[${formatTimeHHMM(item.created_at)}]`;

    const userSpan = document.createElement('span');
    userSpan.className = 'entry-user';
    userSpan.textContent = item.username || 'anon';

    const trackText = document.createElement('span');
    const parts = normalizeTrackParts(item);
    const title = parts.title || 'Untitled';
    const artist = parts.artist ? ` by ${parts.artist}` : '';
    trackText.textContent = `<3 ${title}${artist} `;

    const st = state.stationsBySlug.get(item.station);
    const stationSpan = document.createElement('span');
    stationSpan.className = 'heart-station';
    stationSpan.textContent = `@ ${st ? st.name : item.station || '?'}`;

    row.append(timeSpan, userSpan, trackText, stationSpan);
    return row;
  }

  function renderHearts() {
    if (!heartsMessages) return;
    const frag = document.createDocumentFragment();
    if (state.hearts.length === 0) {
      const empty = document.createElement('div');
      empty.className = 'muted-entry';
      empty.textContent = 'No <3 tracks yet.';
      frag.appendChild(empty);
    } else {
      for (const item of state.hearts) {
        frag.appendChild(buildHeartRow(item));
      }
    }
    heartsMessages.replaceChildren(frag);
    heartsMessages.scrollTop = 0;
  }

  function prependHeartDOM(item) {
    if (!heartsMessages) return;
    const muted = heartsMessages.querySelector('.muted-entry');
    if (muted) muted.remove();
    heartsMessages.prepend(buildHeartRow(item));
    while (heartsMessages.children.length > 100) {
      heartsMessages.lastElementChild.remove();
    }
  }

  function renderHistory() {
    if (!historyList) return;
    const st = getCurrentStation();
    const rawItems = st ? state.history.get(st.slug) || [] : [];
    const np = st ? st.now_playing : null;

    // Skip index 0 when it duplicates the currently playing track
    let items = rawItems;
    if (np && rawItems.length > 0) {
      const npNorm = normalizeTrackParts(np);
      const headNorm = normalizeTrackParts(rawItems[0]);
      if (headNorm.artist === npNorm.artist && headNorm.title === npNorm.title) {
        items = rawItems.slice(1);
      }
    }

    const frag = document.createDocumentFragment();
    if (items.length === 0) {
      const li = document.createElement('li');
      li.className = 'muted-entry';
      li.textContent = 'No recent tracks yet.';
      frag.appendChild(li);
    } else {
      for (const h of items.slice(0, 25)) {
        const li = document.createElement('li');
        li.textContent = formatTrackShort(h) || 'Untitled';
        frag.appendChild(li);
      }
    }
    historyList.replaceChildren(frag);
    scrollHistoryToTop();
  }

  function syncCoverLightboxContent() {
    if (!coverLightbox) return;
    const st = getCurrentStation();
    const np = st ? st.now_playing : null;
    const src = (np && np.cover) || (coverArt && !coverArt.hidden ? coverArt.getAttribute('src') : '');
    if (!src) {
      closeCoverLightbox();
      return;
    }
    if (coverLightboxImg) {
      if (coverLightboxImg.getAttribute('src') !== src) {
        coverLightboxImg.src = src;
      }
      coverLightboxImg.alt = formatTrackShort(np) || 'Album cover';
    }
    if (coverLightboxStation) {
      coverLightboxStation.textContent = st ? `[ ${st.name} ]` : '[ LIVE ]';
    }
    if (coverLightboxCaption) {
      coverLightboxCaption.textContent = formatTrackShort(np) || (st ? st.name : '');
    }
  }

  function openCoverLightbox() {
    if (!coverLightbox || !coverArt || coverArt.hidden || !coverArt.getAttribute('src')) return;
    if (coverCloseTimer !== null) {
      window.clearTimeout(coverCloseTimer);
      coverCloseTimer = null;
    }
    syncCoverLightboxContent();
    coverLightbox.hidden = false;
    coverLightbox.classList.remove('open');
    window.requestAnimationFrame(() => {
      if (!coverLightbox.hidden) {
        coverLightbox.classList.add('open');
      }
    });
  }

  function closeCoverLightbox() {
    if (!coverLightbox || coverLightbox.hidden) return;
    coverLightbox.classList.remove('open');
    if (coverCloseTimer !== null) window.clearTimeout(coverCloseTimer);
    coverCloseTimer = window.setTimeout(() => {
      coverCloseTimer = null;
      coverLightbox.hidden = true;
    }, 240);
  }

  if (coverContainer) {
    coverContainer.addEventListener('click', (ev) => {
      ev.stopPropagation();
      openCoverLightbox();
    });
    coverContainer.addEventListener('keydown', (ev) => {
      if (ev.key === 'Enter' || ev.key === ' ') {
        ev.preventDefault();
        openCoverLightbox();
      }
    });
  }

  if (coverLightbox) {
    coverLightbox.addEventListener('click', (ev) => {
      ev.stopPropagation();
      if (ev.target === coverLightbox || ev.target === coverLightboxImg) {
        closeCoverLightbox();
      }
    });
  }

  if (coverLightboxClose) {
    coverLightboxClose.addEventListener('click', (ev) => {
      ev.stopPropagation();
      closeCoverLightbox();
    });
  }

  window.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && coverLightbox && !coverLightbox.hidden) {
      closeCoverLightbox();
    }
  });

  if (coverArt) {
    coverArt.addEventListener('error', () => {
      coverArt.hidden = true;
      if (coverContainer) coverContainer.classList.remove('has-cover');
      if (coverPlaceholder) coverPlaceholder.hidden = false;
      closeCoverLightbox();
    });
  }

  function renderCover() {
    const st = getCurrentStation();
    const np = st ? st.now_playing : null;
    if (coverPlaceholderSlug) {
      coverPlaceholderSlug.textContent = st ? st.name : '---';
    }

    if (np && np.cover && coverArt) {
      if (coverArt.getAttribute('src') !== np.cover) {
        coverArt.src = np.cover;
      }
      coverArt.alt = formatTrackShort(np) || 'Album cover';
      coverArt.hidden = false;
      if (coverContainer) coverContainer.classList.add('has-cover');
      if (coverPlaceholder) coverPlaceholder.hidden = true;
      if (coverLightbox && !coverLightbox.hidden) {
        syncCoverLightboxContent();
      }
    } else {
      if (coverArt) {
        coverArt.hidden = true;
        coverArt.removeAttribute('src');
      }
      if (coverContainer) coverContainer.classList.remove('has-cover');
      if (coverPlaceholder) coverPlaceholder.hidden = false;
      closeCoverLightbox();
    }
  }

  function applyPanelVisibility(settings) {
    if (historyContainer) historyContainer.hidden = !settings.panelHistory;
    if (chatContainer) {
      const wasHidden = chatContainer.hidden;
      chatContainer.hidden = !settings.panelChat;
      if (wasHidden && !chatContainer.hidden && !chatContainer.classList.contains('collapsed')) {
        clearChatUnread();
        scrollChatToBottom();
      }
    }
    if (heartsContainer) heartsContainer.hidden = !settings.panelHearts;
    if (coverContainer) coverContainer.hidden = !settings.panelCover;
  }

  return {
    renderHistory,
    renderChat,
    appendChatDOM,
    removeChatDOM,
    renderHearts,
    prependHeartDOM,
    renderCover,
    applyPanelVisibility,
    scrollChatToBottom,
    scrollHistoryToTop,
    clearChatUnread,
    getChatUnreadCount: () => chatUnreadCount,
    openCoverLightbox,
    closeCoverLightbox,
    isCoverLightboxOpen: () => Boolean(coverLightbox && !coverLightbox.hidden),
    getUsernameInput: () => (chatUsername ? chatUsername.value.trim() : '') || getSavedUsername() || 'anon',
  };
}
