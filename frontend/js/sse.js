/* sse.js — native EventSource client with automatic GET /api/state resync on reconnect */

export function createSSEClient(handlers) {
  let es = null;
  let hasConnectedOnce = false;
  let needsResync = false;
  let reconnectTimer = null;
  let reconnectAttempt = 0;
  let stopped = false;

  function parseEventData(event) {
    try {
      return JSON.parse(event.data);
    } catch (_) {
      return null;
    }
  }

  function clearReconnectTimer() {
    if (reconnectTimer !== null) {
      window.clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
  }

  function scheduleManualReconnect() {
    if (stopped || reconnectTimer !== null) return;
    const delay = Math.min(15000, 1000 * Math.pow(2, reconnectAttempt));
    reconnectAttempt = Math.min(reconnectAttempt + 1, 6);
    reconnectTimer = window.setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, delay);
  }

  function connect() {
    if (stopped) return;
    clearReconnectTimer();
    if (es) {
      try {
        es.close();
      } catch (_) {
        // Ignore
      }
      es = null;
    }

    es = new EventSource('/api/events');

    es.onopen = () => {
      reconnectAttempt = 0;
      const shouldResync = hasConnectedOnce && needsResync;
      hasConnectedOnce = true;
      needsResync = false;
      if (handlers.onConnectionState) {
        handlers.onConnectionState('connected');
      }
      if (shouldResync && handlers.onResync) {
        handlers.onResync();
      }
    };

    es.onerror = () => {
      needsResync = true;
      if (handlers.onConnectionState) {
        handlers.onConnectionState('reconnecting');
      }
      // If browser gave up (CLOSED), reconnect manually with backoff.
      if (es && es.readyState === EventSource.CLOSED) {
        es.close();
        es = null;
        scheduleManualReconnect();
      }
    };

    es.addEventListener('listeners', (ev) => {
      const data = parseEventData(ev);
      if (data && handlers.onListeners) handlers.onListeners(data);
    });

    es.addEventListener('track', (ev) => {
      const data = parseEventData(ev);
      if (data && handlers.onTrack) handlers.onTrack(data);
    });

    es.addEventListener('chat', (ev) => {
      const data = parseEventData(ev);
      if (data && handlers.onChat) handlers.onChat(data);
    });

    es.addEventListener('chat_delete', (ev) => {
      const data = parseEventData(ev);
      if (data && typeof data.id === 'number' && handlers.onChatDelete) {
        handlers.onChatDelete(data.id);
      }
    });

    es.addEventListener('chat_clear', () => {
      if (handlers.onChatClear) handlers.onChatClear();
    });

    es.addEventListener('heart', (ev) => {
      const data = parseEventData(ev);
      if (data && handlers.onHeart) handlers.onHeart(data);
    });

    es.addEventListener('hearts_clear', () => {
      if (handlers.onHeartsClear) handlers.onHeartsClear();
    });
  }

  // Resync if returning to a tab after network sleep while disconnected.
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible' && !stopped) {
      if (!es || es.readyState === EventSource.CLOSED) {
        needsResync = true;
        connect();
      }
    }
  });

  connect();

  return {
    stop() {
      stopped = true;
      clearReconnectTimer();
      if (es) {
        es.close();
        es = null;
      }
    },
  };
}
