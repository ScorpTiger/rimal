// Convoy mode over Meshtastic LoRa radios (Bluetooth LE link to the radio in each car).
// A minimal protobuf reader/writer covers just the Meshtastic messages Rimal needs, so no large
// protobuf library is bundled. Field numbers follow meshtastic/protobufs (mesh.proto).

/* ---------- protobuf wire format ---------- */
export class PbWriter {
  constructor() { this.b = []; }
  varint(v) { v = BigInt.asUintN(64, BigInt(v)); while (v > 127n) { this.b.push(Number(v & 127n) | 128); v >>= 7n; } this.b.push(Number(v)); return this; }
  tag(f, wt) { return this.varint((f << 3) | wt); }
  uint(f, v) { if (v == null) return this; return this.tag(f, 0).varint(v); }
  bool(f, v) { return v ? this.uint(f, 1) : this; }
  fixed32(f, v) { if (v == null) return this; this.tag(f, 5); const x = v >>> 0; this.b.push(x & 255, (x >>> 8) & 255, (x >>> 16) & 255, (x >>> 24) & 255); return this; }
  sfixed32(f, v) { return v == null ? this : this.fixed32(f, v | 0); }
  bytes(f, u8) { if (u8 == null) return this; this.tag(f, 2).varint(u8.length); for (const x of u8) this.b.push(x); return this; }
  string(f, s) { return s == null ? this : this.bytes(f, new TextEncoder().encode(s)); }
  msg(f, w) { return w ? this.bytes(f, w.done()) : this; }
  done() { return new Uint8Array(this.b); }
}
/** Decode a message into { fieldNumber: [values] }; length-delimited values stay as Uint8Array. */
export function pbRead(u8) {
  const out = {}; let i = 0;
  const vint = () => { let r = 0n, s = 0n, b; do { b = u8[i++]; r |= BigInt(b & 127) << s; s += 7n; } while (b & 128); return r; };
  while (i < u8.length) {
    const t = Number(vint()), f = t >> 3, wt = t & 7; let v;
    if (wt === 0) v = vint();
    else if (wt === 1) { v = u8.slice(i, i + 8); i += 8; }
    else if (wt === 2) { const n = Number(vint()); v = u8.slice(i, i + n); i += n; }
    else if (wt === 5) { v = (u8[i] | (u8[i + 1] << 8) | (u8[i + 2] << 16) | (u8[i + 3] << 24)) >>> 0; i += 4; }
    else throw new Error('Unsupported protobuf wire type ' + wt);
    (out[f] ||= []).push(v);
  }
  return out;
}
const one = (m, f) => m[f]?.[0];
const num = (v) => (typeof v === 'bigint' ? Number(BigInt.asUintN(32, v)) : v);
const str = (v) => (v ? new TextDecoder().decode(v) : '');
const s32 = (v) => (v == null ? null : v | 0);

/* ---------- Meshtastic messages ---------- */
export const PORT = { TEXT: 1, POSITION: 3, NODEINFO: 4, PRIVATE: 256 };
export const BROADCAST = 0xffffffff;

export function decodePosition(u8) {
  const m = pbRead(u8);
  const lat = s32(one(m, 1)), lon = s32(one(m, 2));
  if (lat == null || lon == null || (lat === 0 && lon === 0)) return null;
  return { lat: lat / 1e7, lon: lon / 1e7, alt: one(m, 3) != null ? Number(BigInt.asIntN(32, one(m, 3))) : null, time: one(m, 4) || null, speed: one(m, 15) != null ? num(one(m, 15)) : null, heading: one(m, 16) != null ? num(one(m, 16)) : null };
}
export function encodePosition({ lat, lon, alt, time, speed, heading }) {
  return new PbWriter().sfixed32(1, Math.round(lat * 1e7)).sfixed32(2, Math.round(lon * 1e7))
    .uint(3, alt != null ? BigInt.asUintN(64, BigInt(Math.round(alt))) : null).fixed32(4, time)
    .uint(15, speed != null ? Math.round(speed) : null).uint(16, heading != null ? Math.round(heading) : null).done();
}
function decodeUser(u8) { const m = pbRead(u8); return { id: str(one(m, 1)), longName: str(one(m, 2)), shortName: str(one(m, 3)) }; }

/** Decode a FromRadio message into a small event object. */
export function decodeFromRadio(u8) {
  const m = pbRead(u8);
  if (m[2]) { // packet
    const p = pbRead(one(m, 2));
    const ev = { type: 'packet', from: one(p, 1), to: one(p, 2), channel: num(one(p, 3) ?? 0n), rxTime: one(p, 7) || null, snr: null, rssi: one(p, 12) != null ? Number(BigInt.asIntN(32, one(p, 12))) : null };
    if (p[4]) {
      const d = pbRead(one(p, 4));
      ev.port = num(one(d, 1) ?? 0n); ev.payload = one(d, 2) || new Uint8Array(0);
    }
    return ev;
  }
  if (m[3]) return { type: 'myInfo', myNodeNum: num(one(pbRead(one(m, 3)), 1)) };
  if (m[4]) {
    const n = pbRead(one(m, 4));
    return { type: 'nodeInfo', num: num(one(n, 1)), user: n[2] ? decodeUser(one(n, 2)) : null, position: n[3] ? decodePosition(one(n, 3)) : null, lastHeard: one(n, 5) || null };
  }
  if (m[7]) return { type: 'configComplete', id: num(one(m, 7)) };
  if (m[8]) return { type: 'rebooted' };
  return { type: 'other' };
}
export function toRadioWantConfig(id) { return new PbWriter().uint(3, id).done(); }
export function toRadioPacket({ to = BROADCAST, port, payload, channel = 0, wantAck = false, id }) {
  const data = new PbWriter().uint(1, port).bytes(2, payload);
  const pkt = new PbWriter().fixed32(2, to).uint(3, channel || null).msg(4, data).fixed32(6, id ?? ((Math.random() * 0xfffffff) | 0) + 1).bool(10, wantAck);
  return new PbWriter().msg(1, pkt).done();
}

/* ---------- Rimal's own convoy frame (PRIVATE_APP), so positions keep full precision ---------- */
// "RM" magic, version 1, lat/lon int32 (1e-7°), speed dm/s uint16, heading uint16, flags, name (UTF-8).
export function encodeConvoyFrame({ lat, lon, speed = 0, heading = 0, name = '', flags = 0 }) {
  const nm = new TextEncoder().encode(name.slice(0, 24));
  const b = new Uint8Array(16 + nm.length); const dv = new DataView(b.buffer);
  b[0] = 0x52; b[1] = 0x4d; b[2] = 1; b[3] = flags & 255;
  dv.setInt32(4, Math.round(lat * 1e7), true); dv.setInt32(8, Math.round(lon * 1e7), true);
  dv.setUint16(12, Math.max(0, Math.min(65535, Math.round((speed || 0) * 10))), true);
  dv.setUint16(14, Math.round(((heading || 0) % 360 + 360) % 360), true);
  b.set(nm, 16); return b;
}
export function decodeConvoyFrame(u8) {
  if (!u8 || u8.length < 16 || u8[0] !== 0x52 || u8[1] !== 0x4d || u8[2] !== 1) return null;
  const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
  return { lat: dv.getInt32(4, true) / 1e7, lon: dv.getInt32(8, true) / 1e7, speed: dv.getUint16(12, true) / 10, heading: dv.getUint16(14, true), flags: u8[3], name: new TextDecoder().decode(u8.slice(16)) };
}

/* ---------- Bluetooth link to the radio ---------- */
export const MESH_BLE = {
  service: '6ba1b218-15a8-461f-9fa8-5dcae273eafd',
  toRadio: 'f75c76d2-129e-4dad-a1dd-7866124401e7',
  fromRadio: '2c55e69e-4993-11ed-b878-0242ac120002',
  fromNum: 'ed9da18c-a800-4f66-a670-aa7547e34453',
};

/**
 * Convoy over a Meshtastic radio.
 * client: BleClient-like { requestDevice, connect, disconnect, read, write, startNotifications }.
 * Callbacks: onState(state, msg), onMember(member), onText({from, name, text, at}).
 */
export class Convoy {
  constructor({ client, onState, onMember, onText, log = () => {} }) {
    Object.assign(this, { client, onState, onMember, onText, log });
    this.deviceId = null; this.myNum = null; this.members = new Map(); this.want = false; this.draining = false;
  }
  async pick() {
    const d = await this.client.requestDevice({ services: [MESH_BLE.service], optionalServices: [MESH_BLE.service] });
    return { deviceId: d.deviceId, name: d.name || 'Meshtastic radio' };
  }
  async connect(deviceId) {
    this.want = true; this.deviceId = deviceId; this.onState?.('connecting');
    await this.client.connect(deviceId, () => { this.onState?.('disconnected'); if (this.want) setTimeout(() => this.want && this.connect(deviceId).catch((e) => this.onState?.('error', e.message)), 15000); });
    await this.client.startNotifications(deviceId, MESH_BLE.service, MESH_BLE.fromNum, () => this.drain());
    await this.send(toRadioWantConfig((Math.random() * 0x7fffffff) | 0));
    await this.drain();
    this.onState?.('connected');
  }
  async disconnect() {
    this.want = false;
    if (this.deviceId) { try { await this.client.disconnect(this.deviceId); } catch { /* gone */ } }
    this.onState?.('disconnected');
  }
  async send(bytes) {
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    await this.client.write(this.deviceId, MESH_BLE.service, MESH_BLE.toRadio, dv);
  }
  /** Read FromRadio until it's empty. */
  async drain() {
    if (this.draining) { this.again = true; return; }
    this.draining = true;
    try {
      do {
        this.again = false;
        for (let n = 0; n < 500; n++) {
          const dv = await this.client.read(this.deviceId, MESH_BLE.service, MESH_BLE.fromRadio);
          if (!dv || dv.byteLength === 0) break;
          this.handle(new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength));
        }
      } while (this.again);
    } finally { this.draining = false; }
  }
  member(num) {
    let m = this.members.get(num);
    if (!m) { m = { num, name: `Radio ${(num >>> 0).toString(16).slice(-4)}`, lat: null, lon: null, at: 0, rimal: false }; this.members.set(num, m); }
    return m;
  }
  handle(u8) {
    let ev;
    try { ev = decodeFromRadio(u8); } catch (e) { this.log('convoy: undecodable frame', e.message); return; }
    if (ev.type === 'myInfo') { this.myNum = ev.myNodeNum; return; }
    if (ev.type === 'nodeInfo') {
      if (ev.num === this.myNum) return;
      const m = this.member(ev.num);
      if (ev.user?.longName) m.name = ev.user.longName;
      if (ev.position && !m.rimal) { Object.assign(m, { lat: ev.position.lat, lon: ev.position.lon }); m.at = (ev.lastHeard || ev.position.time || 0) * 1000 || m.at; }
      this.onMember?.(m); return;
    }
    if (ev.type !== 'packet' || ev.port == null || ev.from === this.myNum) return;
    const m = this.member(ev.from);
    if (ev.port === PORT.PRIVATE) {
      const f = decodeConvoyFrame(ev.payload); if (!f) return;
      Object.assign(m, { lat: f.lat, lon: f.lon, speed: f.speed, heading: f.heading, at: Date.now(), rimal: true, rssi: ev.rssi });
      if (f.name) m.name = f.name;
      this.onMember?.(m);
    } else if (ev.port === PORT.POSITION && !m.rimal) {
      const p = decodePosition(ev.payload); if (!p) return;
      Object.assign(m, { lat: p.lat, lon: p.lon, speed: p.speed, heading: p.heading, at: Date.now(), rssi: ev.rssi });
      this.onMember?.(m);
    } else if (ev.port === PORT.NODEINFO) {
      try { const u = decodeUser(ev.payload); if (u.longName) { m.name = u.longName; this.onMember?.(m); } } catch { /* ignore */ }
    } else if (ev.port === PORT.TEXT) {
      this.onText?.({ from: ev.from, name: m.name, text: new TextDecoder().decode(ev.payload), at: Date.now() });
    }
  }
  /** Broadcast our position (Rimal frame, full precision). */
  async sendPosition(fix, name) {
    if (!this.deviceId) return;
    await this.send(toRadioPacket({ port: PORT.PRIVATE, payload: encodeConvoyFrame({ lat: fix.lat, lon: fix.lon, speed: fix.speed, heading: fix.heading, name }) }));
  }
  async sendText(text) {
    if (!this.deviceId) return;
    await this.send(toRadioPacket({ port: PORT.TEXT, payload: new TextEncoder().encode(text.slice(0, 200)) }));
  }
}
