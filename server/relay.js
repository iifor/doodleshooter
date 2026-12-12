#!/usr/bin/env node
// Doodle District relay: a small lobby + message relay for big free-for-all matches.
//
// Peer-to-peer play makes the host's browser forward every message to every other player, which
// tops out around ten people. With this server the host's browser is still the referee (scores,
// pickups, the match clock), but the fan-out happens here: each player sends one stream up and
// gets one batched stream down, so a lobby can hold 50.
//
// No dependencies: a minimal WebSocket server (RFC 6455, text frames only) on Node's http module.
//
//   node server/relay.js            listens on 127.0.0.1:8920 (RELAY_HOST / RELAY_PORT to change)
//
// Rooms are kept apart by a namespace the client sends ('dev' from localhost, 'live' elsewhere),
// so local testing never shows up in live lobby lists even on a shared relay.
'use strict';
const http = require('http');
const crypto = require('crypto');

const PORT = Number(process.env.RELAY_PORT) || 8920;
const HOST = process.env.RELAY_HOST || '127.0.0.1';
const MAX_PLAYERS = Math.max(2, Number(process.env.RELAY_MAX_PLAYERS) || 50);
const MAX_ROOMS = Math.max(1, Number(process.env.RELAY_MAX_ROOMS) || 200);
const MAX_CLIENTS = Math.max(1, Number(process.env.RELAY_MAX_CLIENTS) || 2000);
const FLUSH_MS = 25;              // outgoing batches go out this often
const MAX_FRAME = 64 * 1024;      // biggest message a client may send
const RATE = 120, BURST = 240;    // messages per second a client may send, with some slack
const SLOW_BYTES = 512 * 1024;    // past this much unsent data, position updates to that client are dropped
const DEAD_BYTES = 4 * 1024 * 1024; // past this, the client is cut off
const PING_MS = 10000, PONG_TIMEOUT = 25000;
const NAMESPACES = new Set(['dev', 'live']);
const ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

const clients = new Set();
const rooms = new Map(); // ns + ':' + code -> room

const log = (...a) => { if (!process.env.RELAY_QUIET) console.log(new Date().toISOString(), ...a); };
const makeCode = () => Array.from({ length: 5 }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join('');
const makeId = () => 'r' + crypto.randomBytes(6).toString('hex');

// ---------------------------------------------------------------- WebSocket framing
function frame(opcode, payload) {
  const len = payload.length; let head;
  if (len < 126) { head = Buffer.alloc(2); head[1] = len; }
  else if (len < 65536) { head = Buffer.alloc(4); head[1] = 126; head.writeUInt16BE(len, 2); }
  else { head = Buffer.alloc(10); head[1] = 127; head.writeBigUInt64BE(BigInt(len), 2); }
  head[0] = 0x80 | opcode; return Buffer.concat([head, payload]);
}

class Client {
  constructor(socket) {
    this.socket = socket; this.buf = Buffer.alloc(0); this.parts = null; this.closed = false;
    this.id = makeId(); this.ns = null; this.room = null; this.meta = {}; this.out = []; this.lastPong = Date.now();
    this.tokens = BURST; this.tokenT = Date.now();
    socket.setNoDelay(true);
    socket.on('data', (d) => this._data(d));
    socket.on('close', () => this._gone());
    socket.on('error', () => this._gone());
  }
  _data(d) {
    this.buf = this.buf.length ? Buffer.concat([this.buf, d]) : d;
    for (;;) {
      if (this.buf.length < 2) return;
      const b0 = this.buf[0], b1 = this.buf[1]; const fin = !!(b0 & 0x80), op = b0 & 0x0f, masked = !!(b1 & 0x80);
      let len = b1 & 0x7f, off = 2;
      if (len === 126) { if (this.buf.length < 4) return; len = this.buf.readUInt16BE(2); off = 4; }
      else if (len === 127) { if (this.buf.length < 10) return; const big = this.buf.readBigUInt64BE(2); if (big > BigInt(MAX_FRAME)) return this.close(1009); len = Number(big); off = 10; }
      if (!masked) return this.close(1002);
      if (len > MAX_FRAME) return this.close(1009);
      if (this.buf.length < off + 4 + len) return;
      const mask = this.buf.subarray(off, off + 4); const data = Buffer.from(this.buf.subarray(off + 4, off + 4 + len));
      for (let i = 0; i < len; i++) data[i] ^= mask[i & 3];
      this.buf = this.buf.subarray(off + 4 + len);
      if (op === 0x8) return this.close(1000);
      if (op === 0x9) { this._raw(frame(0xA, data)); continue; }
      if (op === 0xA) { this.lastPong = Date.now(); continue; }
      if (op === 0x1 || op === 0x0) {
        if (op === 0x1) this.parts = [];
        if (!this.parts) return this.close(1002);
        this.parts.push(data);
        if (this.parts.reduce((n, p) => n + p.length, 0) > MAX_FRAME) return this.close(1009);
        if (fin) { const text = Buffer.concat(this.parts).toString('utf8'); this.parts = null; this.lastPong = Date.now(); this._message(text); }
        continue;
      }
      return this.close(1003); // binary or unknown
    }
  }
  _message(text) {
    const now = Date.now(); this.tokens = Math.min(BURST, this.tokens + (now - this.tokenT) * RATE / 1000); this.tokenT = now;
    if (this.tokens < 1) return; this.tokens--;
    let msg; try { msg = JSON.parse(text); } catch (e) { return; }
    if (!msg || typeof msg !== 'object') return;
    try { handle(this, msg); } catch (e) { log('handler error', e && e.stack || e); }
  }
  _raw(buf) { if (this.closed) return; this.socket.write(buf); if (this.socket.writableLength > DEAD_BYTES) this.close(1008); }
  // queue a pre-serialised item; game items may be dropped for a client that cannot keep up
  push(item, droppable = false) { if (this.closed) return; if (droppable && this.socket.writableLength > SLOW_BYTES) return; this.out.push(item); }
  control(obj) { this.push(JSON.stringify(obj)); this.flush(); }
  flush() { if (this.closed || !this.out.length) return; const text = '[' + this.out.join(',') + ']'; this.out = []; this._raw(frame(0x1, Buffer.from(text, 'utf8'))); }
  close(code = 1000) {
    if (this.closed) return; this.flush(); const c = Buffer.alloc(2); c.writeUInt16BE(code); try { this.socket.write(frame(0x8, c)); } catch (e) { /* ignore */ }
    this._gone(); try { this.socket.end(); } catch (e) { /* ignore */ } setTimeout(() => { try { this.socket.destroy(); } catch (e) { /* ignore */ } }, 1000).unref();
  }
  _gone() { if (this.closed) return; this.closed = true; clients.delete(this); leaveRoom(this); }
}

// ---------------------------------------------------------------- rooms
function roomInfo(room) {
  return { code: room.code, players: room.members.size, max: room.max, inMatch: !!room.inMatch, hostName: room.hostName || '', full: room.members.size >= room.max || !room.accepting };
}
function welcome(room) { return { hostId: room.host.id, code: room.code, isPublic: room.isPublic, players: room.members.size, max: room.max, inMatch: !!room.inMatch, hostName: room.hostName || '' }; }
function canJoin(room) { return room.accepting && room.members.size < room.max; }
function openRoom(c, isPublic, wanted) {
  if (rooms.size >= MAX_ROOMS) return c.control({ op: 'err', reason: 'the relay is full' });
  let code = null;
  if (wanted && /^[A-Z0-9]{3,8}$/.test(wanted) && !rooms.has(c.ns + ':' + wanted)) code = wanted;
  for (let i = 0; i < 20 && !code; i++) { const k = makeCode(); if (!rooms.has(c.ns + ':' + k)) code = k; }
  if (!code) return c.control({ op: 'err', reason: 'could not find a free code' });
  const room = { key: c.ns + ':' + code, ns: c.ns, code, isPublic: !!isPublic, max: MAX_PLAYERS, members: new Map(), host: c, accepting: true, inMatch: false, hostName: String(c.meta.name || '').slice(0, 14) };
  rooms.set(room.key, room); room.members.set(c.id, c); c.room = room;
  c.control({ op: 'hosted', code, max: room.max, id: c.id });
  log('room', room.key, isPublic ? 'public' : 'private');
}
function joinRoom(c, room, meta) {
  if (!canJoin(room)) return c.control({ op: 'refused', reason: room.accepting ? 'that lobby is full' : 'that lobby is closed', info: roomInfo(room) });
  c.meta = meta; room.members.set(c.id, c); c.room = room;
  room.host.control({ op: 'peer', id: c.id, meta });
  c.control({ op: 'joined', welcome: welcome(room) });
}
function leaveRoom(c) {
  const room = c.room; if (!room) return; c.room = null; room.members.delete(c.id);
  if (!room.members.size) { rooms.delete(room.key); log('room closed', room.key); return; }
  if (room.host === c) {
    // the earliest-joined player left takes over as referee; nobody has to reconnect
    room.host = room.members.values().next().value; room.accepting = true;
    const peers = [...room.members.keys()];
    for (const m of room.members.values()) m.control({ op: 'host', id: room.host.id, old: c.id, peers });
  } else room.host.control({ op: 'left', id: c.id });
}
function route(c, msg) {
  const room = c.room; if (!room || typeof msg.t !== 'string') return;
  const item = JSON.stringify([msg.t, msg.d === undefined ? null : msg.d, c.id]); const droppable = msg.t === 'ps';
  if (typeof msg.to === 'string') { const m = room.members.get(msg.to); if (m) m.push(item, droppable); return; }
  if (msg.all) { for (const m of room.members.values()) if (m !== c) m.push(item, droppable); return; }
  if (room.host !== c) room.host.push(item, droppable); // plain message: to the referee
}

function handle(c, msg) {
  if (msg.op === 'hello') { if (c.ns) return; c.ns = NAMESPACES.has(msg.ns) ? msg.ns : 'live'; return c.control({ op: 'hi', id: c.id, max: MAX_PLAYERS }); }
  if (!c.ns) return c.close(1008);
  const meta = (m) => ({ name: String(m && m.name || '').slice(0, 14) });
  switch (msg.op) {
    case 'm': return route(c, msg);
    case 'host': leaveRoom(c); c.meta = meta(msg.meta); return openRoom(c, !!msg.public, typeof msg.code === 'string' ? msg.code.toUpperCase() : null);
    case 'join': {
      leaveRoom(c); const code = String(msg.code || '').trim().toUpperCase().replace(/-\d+$/, '');
      const room = rooms.get(c.ns + ':' + code); if (!room) return c.control({ op: 'refused', reason: 'no lobby with that code', missing: true });
      return joinRoom(c, room, meta(msg.meta));
    }
    case 'quick': {
      leaveRoom(c); let best = null;
      for (const r of rooms.values()) if (r.ns === c.ns && r.isPublic && canJoin(r) && (!best || r.members.size > best.members.size)) best = r;
      if (!best) return c.control({ op: 'refused', reason: 'no open public lobbies', missing: true });
      return joinRoom(c, best, meta(msg.meta));
    }
    case 'list': {
      const list = []; for (const r of rooms.values()) if (r.ns === c.ns && r.isPublic) list.push(roomInfo(r));
      list.sort((a, b) => b.players - a.players); return c.control({ op: 'lobbies', list: list.slice(0, 40) });
    }
    case 'info': {
      const room = c.room; if (!room || room.host !== c) return;
      if ('accepting' in msg) room.accepting = !!msg.accepting; if ('inMatch' in msg) room.inMatch = !!msg.inMatch; if ('hostName' in msg) room.hostName = String(msg.hostName || '').slice(0, 14);
      return;
    }
    case 'drop': { // the referee removes someone (idle kick, dead connection)
      const room = c.room; if (!room || room.host !== c || msg.id === c.id) return; const m = room.members.get(msg.id); if (!m) return;
      leaveRoom(m); m.control({ op: 'dropped' }); return;
    }
    case 'leave': return leaveRoom(c);
    default: return;
  }
}

// ---------------------------------------------------------------- server
const server = http.createServer((req, res) => {
  if (req.url === '/health' || req.url === '/relay/health') {
    let players = 0; for (const r of rooms.values()) players += r.members.size;
    res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    return res.end(JSON.stringify({ ok: true, rooms: rooms.size, players, clients: clients.size, max: MAX_PLAYERS }));
  }
  res.writeHead(426, { 'content-type': 'text/plain' }); res.end('websocket only\n');
});
server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  if (!key || String(req.headers.upgrade || '').toLowerCase() !== 'websocket' || clients.size >= MAX_CLIENTS) { socket.end('HTTP/1.1 400 Bad Request\r\n\r\n'); return; }
  const accept = crypto.createHash('sha1').update(key + GUID).digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
  clients.add(new Client(socket));
});
setInterval(() => { for (const c of clients) c.flush(); }, FLUSH_MS);
setInterval(() => {
  const now = Date.now();
  for (const c of clients) { if (now - c.lastPong > PONG_TIMEOUT) c.close(1001); else c._raw(frame(0x9, Buffer.alloc(0))); }
}, PING_MS);
server.listen(PORT, HOST, () => log(`relay listening on ${HOST}:${PORT}, up to ${MAX_PLAYERS} players per lobby`));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { for (const c of clients) c.close(1001); server.close(); setTimeout(() => process.exit(0), 200).unref(); });
