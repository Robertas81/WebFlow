'use strict';
/**
 * Minimal Chrome DevTools Protocol client built on Node's native WebSocket
 * (Node >= 21). No external dependencies.
 */

class CDPConnection {
  constructor(ws) {
    this.ws = ws;
    this.nextId = 1;
    this.pending = new Map(); // id -> {resolve, reject}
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

  static connect(url, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      if (typeof WebSocket === 'undefined') {
        reject(new Error('This Node.js version has no built-in WebSocket (need Node >= 21).'));
        return;
      }
      let ws;
      try {
        ws = new WebSocket(url);
      } catch (e) {
        reject(e);
        return;
      }
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        reject(new Error('CDP connect timeout: ' + url));
      }, timeoutMs);
      ws.addEventListener('open', () => {
        clearTimeout(timer);
        resolve(new CDPConnection(ws));
      });
      ws.addEventListener('error', (e) => {
        clearTimeout(timer);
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
      const { resolve, reject } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      if (msg.error) {
        reject(new Error((msg.error.message || 'CDP error') + (msg.error.data ? ': ' + JSON.stringify(msg.error.data) : '')));
      } else {
        resolve(msg.result);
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

  send(method, params = {}) {
    return new Promise((resolve, reject) => {
      if (this.closed) {
        reject(new Error('CDP connection is closed'));
        return;
      }
      const id = this.nextId++;
      this.pending.set(id, { resolve, reject });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (e) {
        this.pending.delete(id);
        reject(e);
        return;
      }
      setTimeout(() => {
        if (this.pending.has(id)) {
          this.pending.delete(id);
          reject(new Error('CDP command timed out: ' + method));
        }
      }, 30000);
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
    for (const [, p] of this.pending) p.reject(err);
    this.pending.clear();
  }

  close() {
    try { this.ws.close(); } catch { /* already closed */ }
  }
}

module.exports = { CDPConnection };