'use strict';
/**
 * Minimal Chrome DevTools Protocol client built on Node's native WebSocket
 * (Node >= 21). Zero external dependencies.
 *
 * Features:
 *  - Cleans up per-command timers on settlement (no timer leaks)
 *  - Supports AbortSignal and custom timeoutMs per command
 *  - Safe listener management
 */

class CDPConnection {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map(); // id -> { resolve, reject, timer, cleanup }
    this.listeners = new Map(); // method -> Set<fn>
    this.closed = false;
    this.ws.addEventListener('message', (ev) => this._onMessage(ev));
    this.ws.addEventListener('close', () => {
      this.closed = true;
      this._failAll(new Error('CDP connection closed'));
    });
    this.ws.addEventListener('error', () => {
      this.closed = true;
      this._failAll(new Error('CDP connection error'));
    });
  }

  static connect(url, timeoutMs = 10000, { signal } = {}) {
    return new Promise((resolve, reject) => {
      if (typeof WebSocket === 'undefined') {
        reject(new Error('This Node.js version has no built-in WebSocket (need Node >= 21).'));
        return;
      }
      if (signal && signal.aborted) {
        reject(new Error('Aborted before CDP connect'));
        return;
      }
      let settled = false;
      let ws;
      try {
        ws = new WebSocket(url);
      } catch (e) {
        reject(e);
        return;
      }
      const onAbort = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try { ws.close(); } catch { /* ignore */ }
        reject(new Error('CDP connect aborted'));
      };
      if (signal) signal.addEventListener('abort', onAbort, { once: true });

      const cleanup = () => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        try { ws.close(); } catch { /* ignore */ }
        reject(new Error('CDP connect timeout: ' + url));
      }, timeoutMs);

      ws.addEventListener('open', () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(new CDPConnection(ws));
      });
      ws.addEventListener('error', (e) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error('CDP connect error: ' + ((e && e.message) || 'unknown')));
      });
    });
  }

  _onMessage(ev) {
    let msg;
    try {
      msg = JSON.parse(ev.data);
    } catch {
      return;
    }
    if (msg.id !== undefined && this.pending.has(msg.id)) {
      const entry = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      entry.cleanup();
      if (msg.error) {
        entry.reject(new Error((msg.error.message || 'CDP error') + (msg.error.data ? ': ' + JSON.stringify(msg.error.data) : '')));
      } else {
        entry.resolve(msg.result);
      }
    } else if (msg.method) {
      const set = this.listeners.get(msg.method);
      if (set) {
        for (const fn of Array.from(set)) {
          try { fn(msg.params, msg.sessionId); } catch { /* listener errors must not kill the client */ }
        }
      }
    }
  }

  send(method, params = {}, { timeoutMs = 30000, signal } = {}) {
    return new Promise((resolve, reject) => {
      if (this.closed) {
        reject(new Error('CDP connection is closed'));
        return;
      }
      if (signal && signal.aborted) {
        reject(new Error('Run aborted'));
        return;
      }
      const id = this.nextId++;

      const onAbort = () => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        entry.cleanup();
        reject(new Error('CDP command aborted: ' + method));
      };

      const timer = setTimeout(() => {
        const entry = this.pending.get(id);
        if (!entry) return;
        this.pending.delete(id);
        entry.cleanup();
        reject(new Error('CDP command timed out: ' + method));
      }, timeoutMs);

      const cleanup = () => {
        clearTimeout(timer);
        if (signal) signal.removeEventListener('abort', onAbort);
      };

      if (signal) signal.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, { resolve, reject, timer, cleanup });

      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (e) {
        this.pending.delete(id);
        cleanup();
        reject(e);
      }
    });
  }

  on(method, fn) {
    if (!this.listeners.has(method)) this.listeners.set(method, new Set());
    this.listeners.get(method).add(fn);
    return () => {
      const set = this.listeners.get(method);
      if (set) set.delete(fn);
    };
  }

  _failAll(err) {
    for (const [, entry] of this.pending) {
      entry.cleanup();
      entry.reject(err);
    }
    this.pending.clear();
  }

  close() {
    this.closed = true;
    this._failAll(new Error('CDP connection closed'));
    try { this.ws.close(); } catch { /* already closed */ }
  }
}

module.exports = { CDPConnection };
