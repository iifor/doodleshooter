// Networking. Two transports behind one interface:
//  - the relay (server/relay.js), used whenever it answers: one WebSocket per player, the server
//    fans messages out, so a lobby holds up to 50. The host's browser is still the referee.
//  - peer-to-peer over WebRTC with the public PeerJS signalling service, the fallback for a static
//    deploy with no relay: the host player's browser is the authority and forwards everything,
//    every other player connects straight to it, so it stays capped at ten.
//

// Lobby codes are just peer ids. A private lobby takes a random 5 letter code; a public lobby
// claims one of a handful of well-known ids (PUB0..PUB7) so quick play can find it by knocking on
// every slot at once - a directory with no directory server. A connection only counts once the
// host has answered with a welcome, so a full or closed lobby can be skipped for the next one.

// a local dev server gets its own namespace so testing can never wander into a live lobby
const LOCAL = typeof location !== 'undefined' && /^(localhost|127\.0\.0\.1|\[::1\])$/.test(location.hostname);
const PREFIX = LOCAL ? 'doodledev-' : 'doodledistrict-';
const PUBLIC_SLOTS = 16;
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
export const makeCode = () => Array.from({ length: 5 }, () => ALPHABET[Math.floor(Math.random() * ALPHABET.length)]).join('');
const PEER_OPTS = { debug: 0, config: { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }, { urls: 'stun:stun1.l.google.com:19302' }, { urls: 'stun:stun.cloudflare.com:3478' }] } };
const JOIN_TIMEOUT = 14000, QUICK_TIMEOUT = 11000, SIGNAL_TIMEOUT = 12000;

function peerAvailable() { return typeof window !== 'undefined' && typeof window.Peer === 'function'; }
import { RelayLink, relayURL } from './relay.js';
const P2P_MAX = 10, RELAY_RETRY_MS = 30000;
const idFromError = (err) => { const m = /peer\s+(\S+)/.exec(String(err && err.message || '')); return m ? m[1] : null; };

export class Net {
  constructor() {
    this.peer = null; this.conns = new Map(); this.isHost = false; this.id = null; this.code = null; this.hostId = null;
    this.handlers = new Map(); this.connected = false; this.onPeerJoin = null; this.onPeerLeave = null; this.onDisconnect = null;
    this.link = null; this.viaRelay = false; this.relayMax = 0; this._relayDownUntil = 0; this._info = { accepting: true, inMatch: false, hostName: '' };
    this.onHostChange = null; this.stats = { sent: 0, recv: 0 }; this.isPublic = false;
  }
  get active() { return (!!this.peer || this.viaRelay) && this.connected; }
  get maxPlayers() { return this.viaRelay ? (this.link && this.link.max) || this.relayMax || P2P_MAX : P2P_MAX; }
  // how big a lobby can get from here: the relay's cap once it has answered, else peer-to-peer's
  get capacity() { return this.relayMax || P2P_MAX; }
  // the referee's lobby state; on the relay it is also what the lobby list shows
  get accepting() { return this._info.accepting; } set accepting(v) { this._info.accepting = !!v; this._pushInfo(); }
  get inMatch() { return this._info.inMatch; } set inMatch(v) { this._info.inMatch = !!v; this._pushInfo(); }
  get hostName() { return this._info.hostName; } set hostName(v) { this._info.hostName = String(v || ''); this._pushInfo(); }
  _pushInfo() { if (this.viaRelay && this.isHost && this.link) this.link.send({ op: 'info', ...this._info }); }
  get peerIds() { return [...this.conns.keys()]; }
  on(type, fn) { this.handlers.set(type, fn); }
  _emit(type, data, from) { const h = this.handlers.get(type); if (h) h(data, from); }

  _newPeer(id) {
    return new Promise((resolve, reject) => {
      if (!peerAvailable()) return reject(new Error('networking library did not load'));
      const peer = new window.Peer(id, PEER_OPTS); let settled = false;
      const timer = setTimeout(() => { if (!settled) { settled = true; peer.destroy(); reject(new Error('signalling server timed out')); } }, SIGNAL_TIMEOUT);
      peer.on('open', () => { if (settled) return; settled = true; clearTimeout(timer); resolve(peer); });
      peer.on('error', (err) => { if (settled) return; settled = true; clearTimeout(timer); peer.destroy(); reject(err); });
    });
  }
  _wire(conn) {
    conn.on('data', (msg) => { this.stats.recv++; if (!msg || typeof msg !== 'object') return; this._route(msg, conn.peer); });
    conn.on('close', () => this._drop(conn.peer));
    conn.on('error', () => this._drop(conn.peer));
  }
  _drop(pid) {
    if (this.leaving || !this.conns.has(pid)) return; this.conns.delete(pid);
    if (this.isHost) { if (this.onPeerLeave) this.onPeerLeave(pid); this.broadcast('leave', { id: pid }); }
    else if (pid === this.hostId) { this.connected = false; if (this.onDisconnect) this.onDisconnect(); }
  }
  _route(msg, from) {
    // clients can address each other; the host forwards those
    if (this.isHost && msg.to && msg.to !== this.id) { const c = this.conns.get(msg.to); if (c && c.open) c.send(msg); return; }
    if (this.isHost && msg.relay) { for (const [pid, c] of this.conns) if (pid !== from && c.open) c.send({ t: msg.t, d: msg.d, from }); }
    this._emit(msg.t, msg.d, msg.from || from);
  }
  _keepAlive(peer) { peer.on('disconnected', () => { if (this.peer === peer && !peer.destroyed) { try { peer.reconnect(); } catch (e) { /* ignore */ } } }); }

  // ---- lobby creation / joining ----
  async host({ isPublic = false, code = null } = {}) {
    this.leave();
    if (!code) { const link = await this._relay(); if (link) return this._relayHost(link, isPublic); }
    this.isHost = true; this.isPublic = isPublic;
    if (code) { this.code = String(code).toUpperCase(); this.peer = await this._newPeer(PREFIX + this.code); }
    else if (isPublic) {
      for (let slot = 0; slot < PUBLIC_SLOTS; slot++) {
        try { this.peer = await this._newPeer(PREFIX + 'PUB' + slot); this.code = 'PUB' + slot; break; } catch (e) { if (!(e && e.type === 'unavailable-id')) throw e; }
      }
      if (!this.peer) throw new Error('all public lobbies are busy - host a private one');
    } else {
      for (let tries = 0; tries < 3 && !this.peer; tries++) {
        this.code = makeCode();
        try { this.peer = await this._newPeer(PREFIX + this.code); } catch (e) { if (!(e && e.type === 'unavailable-id') || tries === 2) throw e; }
      }
    }
    this.id = this.peer.id; this.hostId = this.id; this.connected = true; this.accepting = true;
    this.peer.on('connection', (conn) => this._incoming(conn));
    this._keepAlive(this.peer);
    return this.code;
  }
  // someone knocking: a quick-play probe is told how full we are and only seated once it says it is staying
  _incoming(conn) {
    conn.on('open', () => {
      // a full lobby still says who it is, so the lobby list can show it
      if (!this.accepting || this.conns.size >= this.maxPlayers - 1) { conn.send({ t: 'refused', d: { reason: this.accepting ? 'that lobby is full' : 'that lobby is closed', code: this.aliasCode || this.code, players: this.conns.size + 1, max: this.maxPlayers, inMatch: !!this.inMatch, hostName: this.hostName } }); setTimeout(() => { try { conn.close(); } catch (e) { /* ignore */ } }, 600); return; }
      const seat = () => { if (this.conns.has(conn.peer)) return; this.conns.set(conn.peer, conn); this._wire(conn); if (this.onPeerJoin) this.onPeerJoin(conn.peer, conn.metadata || {}); };
      const welcome = { hostId: this.id, code: this.aliasCode || this.code, isPublic: this.isPublic, players: this.conns.size + 1, max: this.maxPlayers, inMatch: !!this.inMatch, hostName: this.hostName };
      if (conn.metadata && conn.metadata.probe) {
        conn.send({ t: 'welcome', d: welcome, from: this.id });
        const onData = (msg) => { if (msg && msg.t === 'stay') { conn.off('data', onData); seat(); } };
        conn.on('data', onData);
      } else { conn.send({ t: 'welcome', d: welcome, from: this.id }); seat(); }
    });
  }
  // after a host transfer the lobby lives on a generation code; keep trying to open the original code
  // as a second front door so it stays the code people know
  claimAlias(code, tries = 20) {
    if (this.viaRelay || !this.isHost || this.alias || this._aliasTimer) return;
    const attempt = async () => {
      this._aliasTimer = null; if (!this.isHost || this.alias) return;
      try { const peer = await this._newPeer(PREFIX + code); if (!this.isHost) { peer.destroy(); return; } this.alias = peer; this.aliasCode = code; peer.on('connection', (conn) => this._incoming(conn)); if (this.onAlias) this.onAlias(code); }
      catch (e) { if (--tries > 0) this._aliasTimer = setTimeout(attempt, 6000); }
    };
    this._aliasTimer = setTimeout(attempt, 1500);
  }
  async join(code, meta = {}, wantId = null) {
    this.leave(); this.isHost = false; code = String(code || '').trim().toUpperCase();
    if (!code) throw new Error('enter a lobby code');
    // a relay lobby first; a code the relay does not know may still be a peer-to-peer lobby
    const link = await this._relay();
    if (link) { const r = await this._relayJoin(link, { op: 'join', code, meta }); if (r) return r; }
    this.peer = await this._newPeer(null);
    this.id = this.peer.id; this._keepAlive(this.peer);
    // a lobby that changed hosts lives on a generation code; the plain code still finds it
    const base = code.replace(/-\d+$/, ''); const ids = [code, ...['-1', '-2', '-3'].map((suf) => base + suf).filter((c) => c !== code)].map((c) => PREFIX + c);
    let res; try { res = await this._knockAny(ids, meta, JOIN_TIMEOUT); } catch (e) { this.leave(); throw e; }
    const { hostId, conn, welcome } = res; this._adopt(hostId, conn, welcome); this.code = (welcome && welcome.code) || hostId.slice(PREFIX.length); return this.code;
  }
  // try every public slot at the same time and take the first host that says welcome
  async quickJoin(meta = {}, onStatus = null) {
    this.leave(); this.isHost = false;
    const link = await this._relay();
    if (link) { if (onStatus) onStatus('正在寻找开放的大厅…'); const r = await this._relayJoin(link, { op: 'quick', meta }); if (r) return r; throw new Error('no open public lobbies'); }
    this.peer = await this._newPeer(null); this.id = this.peer.id; this._keepAlive(this.peer);
    if (onStatus) onStatus('正在寻找开放的大厅…');
    const ids = []; for (let i = 0; i < PUBLIC_SLOTS; i++) for (const suf of ['', '-1', '-2', '-3']) ids.push(PREFIX + 'PUB' + i + suf);
    const winner = await new Promise((resolve) => {
      let pending = ids.length, done = false; const attempts = [], offers = []; let gather = null;
      const pick = () => { if (!offers.length) return null; offers.sort((a, b) => (b.welcome.players || 0) - (a.welcome.players || 0)); return offers[0]; };
      const settle = () => { if (done) return; done = true; clearTimeout(timer); clearTimeout(gather); this.peer.off('error', onErr); const val = pick(); for (const a of attempts) if (!val || a.conn !== val.conn) { try { a.conn.close(); } catch (e) { /* ignore */ } } resolve(val); };
      const failOne = (a) => { if (a.done) return; a.done = true; pending--; if (pending <= 0) settle(); };
      const onErr = (err) => { if (err && err.type === 'peer-unavailable') { const a = attempts.find((x) => x.hostId === idFromError(err)); if (a) failOne(a); } };
      this.peer.on('error', onErr);
      const timer = setTimeout(settle, QUICK_TIMEOUT);
      const probeMeta = { ...meta, probe: true };
      for (const hostId of ids) {
        let conn; try { conn = this.peer.connect(hostId, { reliable: true, serialization: 'json', metadata: probeMeta }); } catch (e) { pending--; continue; }
        const a = { conn, hostId, done: false }; attempts.push(a);
        conn.on('data', (msg) => { if (!msg || a.done) return; if (msg.t === 'welcome') { a.done = true; pending--; offers.push({ conn, hostId, welcome: msg.d }); if (onStatus) onStatus(`找到 ${offers.length} 个开放大厅…`); if (pending <= 0) settle(); else if (!gather) gather = setTimeout(settle, 1500); } else if (msg.t === 'refused') failOne(a); });
        conn.on('error', () => failOne(a)); conn.on('close', () => failOne(a));
      }
      if (pending <= 0) settle();
    });
    if (!winner) { this.leave(); throw new Error('no open public lobbies'); }
    winner.conn.send({ t: 'stay' });
    this._adopt(winner.hostId, winner.conn, winner.welcome); this.code = (winner.welcome && winner.welcome.code) || winner.hostId.slice(PREFIX.length); return this.code;
  }
  // knock on several ids at once; the first welcome wins, a refusal or a missing lobby on every one fails
  // a look at every public lobby: who is hosting, how full, whether a match is on. Nothing is joined.
  async listLobbies(meta = {}, onStatus = null) {
    if (this.active) throw new Error('leave the lobby first');
    const link = await this._relay();
    if (link) {
      let res; try { res = await link.request({ op: 'list' }, ['lobbies']); } finally { if (!this.active) { link.close(); if (this.link === link) this.link = null; } }
      return (res.list || []).map((l) => ({ id: l.code, code: l.code, players: l.players || 0, max: l.max || this.capacity, inMatch: !!l.inMatch, hostName: l.hostName || '', full: !!l.full }));
    }
    const peer = await this._newPeer(null);
    const ids = []; for (let i = 0; i < PUBLIC_SLOTS; i++) for (const suf of ['', '-1', '-2', '-3']) ids.push(PREFIX + 'PUB' + i + suf);
    const found = await new Promise((resolve) => {
      let pending = ids.length, done = false; const attempts = [], offers = []; let gather = null;
      const settle = () => { if (done) return; done = true; clearTimeout(timer); clearTimeout(gather); peer.off('error', onErr); for (const a of attempts) { try { a.conn.close(); } catch (e) { /* ignore */ } } resolve(offers); };
      const failOne = (a) => { if (a.done) return; a.done = true; pending--; if (pending <= 0) settle(); };
      const onErr = (err) => { if (err && err.type === 'peer-unavailable') { const a = attempts.find((x) => x.hostId === idFromError(err)); if (a) failOne(a); } };
      peer.on('error', onErr);
      const timer = setTimeout(settle, QUICK_TIMEOUT);
      const probeMeta = { ...meta, probe: true };
      for (const hostId of ids) {
        let conn; try { conn = peer.connect(hostId, { reliable: true, serialization: 'json', metadata: probeMeta }); } catch (e) { pending--; continue; }
        const a = { conn, hostId, done: false }; attempts.push(a);
        conn.on('data', (msg) => { if (!msg || a.done) return; if (msg.t === 'welcome' || msg.t === 'refused') { a.done = true; pending--; const d = msg.d || {}; offers.push({ id: hostId.slice(PREFIX.length), code: d.code || hostId.slice(PREFIX.length), players: d.players || 0, max: d.max || 10, inMatch: !!d.inMatch, hostName: d.hostName || '', full: msg.t === 'refused' }); if (onStatus) onStatus(`找到 ${offers.length} 个…`); if (pending <= 0) settle(); else if (!gather) gather = setTimeout(settle, 2200); } });
        conn.on('error', () => failOne(a)); conn.on('close', () => failOne(a));
      }
      if (pending <= 0) settle();
    });
    try { peer.destroy(); } catch (e) { /* ignore */ }
    // one lobby can answer on more than one id after a host change; keep the fuller answer per code
    const byCode = new Map(); for (const o of found) { const k = o.code.replace(/-\d+$/, ''); const prev = byCode.get(k); if (!prev || o.players > prev.players) byCode.set(k, { ...o, code: k }); }
    return [...byCode.values()].sort((a, b) => b.players - a.players);
  }
  _knockAny(ids, meta, timeoutMs) {
    return new Promise((resolve, reject) => {
      let pending = ids.length, done = false, lastErr = null; const attempts = [];
      const finish = (err, val) => { if (done) return; done = true; clearTimeout(timer); this.peer.off('error', onErr); for (const a of attempts) if (!val || a.conn !== val.conn) { try { a.conn.close(); } catch (e) { /* ignore */ } } if (val) resolve(val); else reject(err || new Error('no lobby with that code')); };
      const failOne = (a, err) => { if (a.done) return; a.done = true; if (err && !/no lobby/.test(String(err.message))) lastErr = err; pending--; if (pending <= 0) finish(lastErr || new Error('no lobby with that code')); };
      const onErr = (err) => { if (err && err.type === 'peer-unavailable') { const a = attempts.find((x) => x.hostId === idFromError(err)); if (a) failOne(a, new Error('no lobby with that code')); } };
      this.peer.on('error', onErr);
      const timer = setTimeout(() => finish(new Error('no answer from that lobby')), timeoutMs);
      for (const hostId of ids) {
        let conn; try { conn = this.peer.connect(hostId, { reliable: true, serialization: 'json', metadata: meta }); } catch (e) { pending--; continue; }
        const a = { conn, hostId, done: false }; attempts.push(a);
        conn.on('data', (msg) => { if (!msg || a.done) return; if (msg.t === 'welcome') { a.done = true; finish(null, { hostId, conn, welcome: msg.d }); } else if (msg.t === 'refused') failOne(a, new Error(msg.d && msg.d.reason || 'the lobby turned you away')); });
        conn.on('error', (e) => failOne(a, e instanceof Error ? e : new Error('could not connect'))); conn.on('close', () => failOne(a, null));
      }
      if (pending <= 0) finish(lastErr || new Error('no lobby with that code'));
    });
  }
  _knock(hostId, meta, timeoutMs) {
    return new Promise((resolve, reject) => {
      let conn; try { conn = this.peer.connect(hostId, { reliable: true, serialization: 'json', metadata: meta }); } catch (e) { return reject(new Error('could not start a connection')); }
      let done = false;
      const finish = (err, val) => { if (done) return; done = true; clearTimeout(timer); this.peer.off('error', onErr); if (err) { try { conn.close(); } catch (e) { /* ignore */ } reject(err); } else resolve(val); };
      const timer = setTimeout(() => finish(new Error('no answer from that lobby')), timeoutMs);
      const onErr = (err) => { if (err && err.type === 'peer-unavailable' && idFromError(err) === hostId) finish(new Error('no lobby with that code')); };
      this.peer.on('error', onErr);
      conn.on('data', (msg) => { if (!msg) return; if (msg.t === 'welcome') finish(null, { conn, welcome: msg.d }); else if (msg.t === 'refused') finish(new Error(msg.d && msg.d.reason || 'the lobby turned you away')); });
      conn.on('error', (e) => finish(e instanceof Error ? e : new Error('could not connect')));
      conn.on('close', () => finish(new Error('the lobby closed the connection')));
    });
  }
  _adopt(hostId, conn, welcome) {
    this.hostId = hostId; this.conns.set(hostId, conn); this.connected = true; this.isPublic = !!(welcome && welcome.isPublic); this._wire(conn);
  }
  leave() {
    // closing our own connections must not look like other people leaving
    this.leaving = true; if (this.link) { this.link.send({ op: 'leave' }); this.link.close(); this.link = null; } this.viaRelay = false; clearTimeout(this._aliasTimer); this._aliasTimer = null; if (this.alias) { try { this.alias.destroy(); } catch (e) { /* ignore */ } } this.alias = null; this.aliasCode = null;
    for (const c of this.conns.values()) { try { c.close(); } catch (e) { /* ignore */ } }
    this.conns.clear(); if (this.peer) { try { this.peer.destroy(); } catch (e) { /* ignore */ } }
    this.peer = null; this.connected = false; this.isHost = false; this.id = null; this.code = null; this.hostId = null; this.leaving = false;
  }

  // ---- relay transport ----
  // an open relay connection, or null when there is none (then the caller falls back to peer-to-peer)
  async _relay() {
    if (this.link && this.link.open) return this.link;
    if (Date.now() < this._relayDownUntil) return null;
    const link = new RelayLink(relayURL());
    try { await link.connect(); } catch (e) { this._relayDownUntil = Date.now() + RELAY_RETRY_MS; return null; }
    this.link = link; this.relayMax = link.max || this.relayMax; return link;
  }
  // ask once at start-up so the menus can say how many players a lobby holds
  async probeRelay() { if (this.relayMax || this.active) return this.capacity; const link = await this._relay(); if (link && !this.active) { link.close(); this.link = null; } return this.capacity; }
  _relayAdopt(link, hostId) {
    this.viaRelay = true; this.connected = true; this.id = link.id; this.hostId = hostId; this.isHost = hostId === link.id;
    this.conns.clear();
    link.onGame = (t, d, from) => { this.stats.recv++; this._emit(t, d, from); };
    link.onControl = (c) => this._relayControl(c);
    link.onClose = () => { if (this.link !== link || !this.connected) return; this.connected = false; if (this.onDisconnect) this.onDisconnect(); };
    if (!this.isHost) this.conns.set(hostId, this._stub(hostId));
  }
  // stand-ins for PeerJS connections, so code that closes one (kicks, dead links) works on both
  _stub(pid) { return { peer: pid, open: true, send: (m) => this.sendTo(pid, m.t, m.d), close: () => { if (this.isHost && this.link) this.link.send({ op: 'drop', id: pid }); } }; }
  async _relayHost(link, isPublic) {
    const r = await link.request({ op: 'host', public: !!isPublic, meta: { name: this.hostName } }, ['hosted', 'err']);
    if (r.op === 'err') { this.leave(); throw new Error(r.reason || 'could not open a lobby'); }
    this.isPublic = !!isPublic; this.code = r.code; this._relayAdopt(link, link.id); this._pushInfo();
    return this.code;
  }
  // null when the relay has no such lobby, so the caller can try peer-to-peer
  async _relayJoin(link, req) {
    let r; try { r = await link.request(req, ['joined', 'refused']); } catch (e) { this.leave(); throw e; }
    if (r.op === 'refused') { if (r.missing) { link.close(); this.link = null; return null; } this.leave(); throw new Error(r.reason || 'the lobby turned you away'); }
    const w = r.welcome || {}; this._relayAdopt(link, w.hostId); this.isPublic = !!w.isPublic; this.code = w.code; return this.code;
  }
  _relayControl(c) {
    if (c.op === 'peer' && this.isHost) { this.conns.set(c.id, this._stub(c.id)); if (this.onPeerJoin) this.onPeerJoin(c.id, c.meta || {}); }
    else if (c.op === 'left') this._drop(c.id);
    else if (c.op === 'host') {
      // the referee left: the relay has already picked the next one, nobody reconnects
      const old = this.hostId; this.hostId = c.id; this.isHost = c.id === this.id; this.conns.clear();
      if (this.isHost) { for (const pid of c.peers || []) if (pid !== this.id) this.conns.set(pid, this._stub(pid)); this._pushInfo(); } else this.conns.set(c.id, this._stub(c.id));
      if (this.onHostChange) this.onHostChange(c.id, old);
    } else if (c.op === 'dropped') { this.connected = false; if (this.onDisconnect) this.onDisconnect(); }
  }

  // ---- messaging ----
  // host: to everyone; client: to the host (and on to everyone if relay is set)
  send(type, data, relay = false) {
    this.stats.sent++;
    // on the relay the server does the fanning out: the host's messages and relayed ones go to all
    if (this.viaRelay) { if (this.link) this.link.send({ op: 'm', t: type, d: data, all: this.isHost || relay }); return; }
    if (this.isHost) { const m = { t: type, d: data, from: this.id }; for (const c of this.conns.values()) if (c.open) c.send(m); }
    else { const c = this.conns.get(this.hostId); if (c && c.open) c.send({ t: type, d: data, relay }); }
  }
  broadcast(type, data) { this.send(type, data, true); }
  sendTo(pid, type, data) {
    this.stats.sent++;
    if (this.viaRelay) { if (this.link) this.link.send({ op: 'm', t: type, d: data, to: pid }); return; }
    if (this.isHost) { const c = this.conns.get(pid); if (c && c.open) c.send({ t: type, d: data, from: this.id }); }
    else { const c = this.conns.get(this.hostId); if (c && c.open) c.send({ t: type, d: data, to: pid, from: this.id }); }
  }
}
