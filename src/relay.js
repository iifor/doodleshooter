// The browser end of the relay server (server/relay.js). One WebSocket per player; the server
// batches what it sends down, so a frame is a JSON array of items: [type, data, from] for game
// messages, or an object with an `op` for lobby bookkeeping.
//
// Where the relay lives: on a local dev page it is a separate `node server/relay.js` on port 8920;
// on a deployed site nginx proxies it at /relay on the same host. A static host without it just
// fails the connection, and the game falls back to peer-to-peer.

const LOCAL = typeof location !== 'undefined' && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
export const RELAY_NS = LOCAL ? 'dev' : 'live';

export function relayURL() {
  if (typeof location === 'undefined' || !/^https?:$/.test(location.protocol)) return null;
  if (LOCAL) return `ws://${location.hostname}:8920/relay`;
  return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}/relay`;
}

export class RelayLink {
  constructor(url) {
    this.url = url; this.ws = null; this.id = null; this.max = 0; this.waiters = [];
    this.onGame = null; this.onControl = null; this.onClose = null; this.closed = false;
  }
  get open() { return !!this.ws && this.ws.readyState === 1 && !this.closed; }

  // connect and say hello; resolves once the server has given us an id
  connect(timeoutMs = 3500) {
    return new Promise((resolve, reject) => {
      if (typeof WebSocket !== 'function' || !this.url) return reject(new Error('relay unavailable'));
      let ws; try { ws = new WebSocket(this.url); } catch (e) { return reject(new Error('relay unavailable')); }
      this.ws = ws; let settled = false;
      const fail = (why) => { if (settled) return; settled = true; clearTimeout(timer); this.close(); reject(new Error(why)); };
      const timer = setTimeout(() => fail('relay unavailable'), timeoutMs);
      ws.onopen = () => this.send({ op: 'hello', ns: RELAY_NS });
      ws.onerror = () => fail('relay unavailable');
      ws.onclose = () => { if (!settled) fail('relay unavailable'); else this._closed(); };
      ws.onmessage = (ev) => {
        let items; try { items = JSON.parse(ev.data); } catch (e) { return; }
        if (!Array.isArray(items)) items = [items];
        for (const it of items) {
          if (!settled) { if (it && it.op === 'hi') { settled = true; clearTimeout(timer); this.id = it.id; this.max = it.max || 0; resolve(this); } continue; }
          this._item(it);
        }
      };
    });
  }
  _item(it) {
    if (Array.isArray(it)) { if (this.onGame) this.onGame(it[0], it[1], it[2]); return; }
    if (!it || typeof it.op !== 'string') return;
    const w = this.waiters.findIndex((x) => x.ops.includes(it.op));
    if (w >= 0) { const [x] = this.waiters.splice(w, 1); clearTimeout(x.timer); x.resolve(it); return; }
    if (this.onControl) this.onControl(it);
  }
  // send a request and wait for the first answer with one of the given ops
  request(msg, ops, timeoutMs = 8000) {
    return new Promise((resolve, reject) => {
      if (!this.open) return reject(new Error('relay unavailable'));
      const x = { ops, resolve, reject, timer: setTimeout(() => { const i = this.waiters.indexOf(x); if (i >= 0) this.waiters.splice(i, 1); reject(new Error('signalling server timed out')); }, timeoutMs) };
      this.waiters.push(x); this.send(msg);
    });
  }
  send(obj) { if (this.ws && this.ws.readyState === 1) { try { this.ws.send(JSON.stringify(obj)); } catch (e) { /* ignore */ } } }
  _closed() {
    if (this.closed) return; this.closed = true;
    for (const x of this.waiters.splice(0)) { clearTimeout(x.timer); x.reject(new Error('relay connection lost')); }
    if (this.onClose) this.onClose();
  }
  close() {
    const ws = this.ws; this.onClose = null; this._closed();
    if (ws) { ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null; try { ws.close(); } catch (e) { /* ignore */ } }
  }
}
