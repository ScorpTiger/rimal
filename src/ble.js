// Bluetooth LE helpers and the battery monitor (BM2 / BM6 style clip-on monitors).
// BLE access goes through @capacitor-community/bluetooth-le (Web Bluetooth in a desktop browser).
import { BleClient, numbersToDataView } from '@capacitor-community/bluetooth-le';

let ready = null;
/** Initialise Bluetooth once (asks for permission on Android 12+). */
export async function bleInit() {
  if (!ready) ready = BleClient.initialize({ androidNeverForLocation: true }).then(() => true).catch((e) => { ready = null; throw e; });
  return ready;
}
export { BleClient };

/* ---------- AES-128 single block (CBC, zero IV, no padding) via WebCrypto ---------- */
const subtle = globalThis.crypto?.subtle;
async function importKey(key) { return subtle.importKey('raw', new Uint8Array(key), { name: 'AES-CBC' }, false, ['encrypt', 'decrypt']); }
/** Encrypt exactly 16 bytes (no padding). */
export async function aesEncryptBlock(key, block) {
  const k = await importKey(key);
  const out = new Uint8Array(await subtle.encrypt({ name: 'AES-CBC', iv: new Uint8Array(16) }, k, new Uint8Array(block)));
  return out.slice(0, 16); // WebCrypto adds a padding block; the first block is the raw result
}
/** Decrypt 16-byte multiples without padding (WebCrypto insists on PKCS#7, so add a valid pad block). */
export async function aesDecrypt(key, data) {
  const k = await importKey(key);
  const c = new Uint8Array(data);
  const last = c.slice(c.length - 16);
  // A block that decrypts to sixteen 0x10 bytes when chained after `last`.
  const pad = (await new Uint8Array(await subtle.encrypt({ name: 'AES-CBC', iv: last }, k, new Uint8Array(16).fill(16)))).slice(0, 16);
  const all = new Uint8Array(c.length + 16); all.set(c); all.set(pad, c.length);
  return new Uint8Array(await subtle.decrypt({ name: 'AES-CBC', iv: new Uint8Array(16) }, k, all));
}
const hex = (u8) => [...u8].map((b) => b.toString(16).padStart(2, '0')).join('');
const fromHex = (h) => new Uint8Array(h.match(/../g).map((x) => parseInt(x, 16)));

/* ---------- BM2 / BM6 protocol ----------
   Both use service FFF0 and notify on FFF4 with AES-encrypted 16-byte frames.
   BM2 sends voltage frames on its own; BM6 needs a request written to FFF3 first. */
export const BM = {
  service: '0000fff0-0000-1000-8000-00805f9b34fb',
  notify: '0000fff4-0000-1000-8000-00805f9b34fb',
  write: '0000fff3-0000-1000-8000-00805f9b34fb',
  keys: {
    bm2: [108, 101, 97, 103, 101, 110, 100, 255, 254, 49, 56, 56, 50, 52, 54, 54],
    bm6: [108, 101, 97, 103, 101, 110, 100, 255, 254, 48, 49, 48, 48, 48, 48, 57],
  },
  bm6Request: 'd1550700000000000000000000000000',
};
/** Decode one decrypted frame. Returns { volts, soc?, tempC? } or null. */
export function parseBmFrame(model, plain) {
  const h = hex(plain);
  if (model === 'bm6') {
    if (!h.startsWith('d15507')) return null;
    const volts = parseInt(h.slice(15, 18), 16) / 100;
    const t = parseInt(h.slice(8, 10), 16);
    return { volts, soc: parseInt(h.slice(12, 14), 16), tempC: h.slice(6, 8) === '01' ? -t : t };
  }
  const volts = parseInt(h.slice(2, 5), 16) / 100;
  return volts > 3 && volts < 40 ? { volts } : null;
}
export async function decodeBm(model, bytes) {
  const plain = await aesDecrypt(BM.keys[model], bytes);
  return parseBmFrame(model, plain.slice(0, 16));
}
export async function bm6RequestFrame() { return aesEncryptBlock(BM.keys.bm6, fromHex(BM.bm6Request)); }

/** Battery monitor connection. onReading({volts, soc?, tempC?, at}); onState('connecting'|'connected'|'disconnected'|'error', msg). */
export class BatteryMonitor {
  constructor({ onReading, onState, client = BleClient } = {}) {
    this.client = client; this.onReading = onReading; this.onState = onState;
    this.deviceId = null; this.model = null; this.timer = null; this.want = false;
  }
  /** Show the system picker for a monitor. Returns { deviceId, name }. */
  async pick() {
    if (this.client === BleClient) await bleInit();
    const d = await this.client.requestDevice({ services: [BM.service], optionalServices: [BM.service] });
    return { deviceId: d.deviceId, name: d.name || 'Battery monitor' };
  }
  async connect(deviceId, name = '') {
    this.want = true; this.deviceId = deviceId;
    this.model = /bm6|battery monitor6/i.test(name) ? 'bm6' : 'bm2';
    this.onState?.('connecting');
    try {
      if (this.client === BleClient) await bleInit();
      await this.client.connect(deviceId, () => { this.onState?.('disconnected'); clearInterval(this.timer); if (this.want) setTimeout(() => this.want && this.connect(deviceId, name).catch(() => {}), 15000); });
      await this.client.startNotifications(deviceId, BM.service, BM.notify, async (dv) => {
        try {
          const bytes = new Uint8Array(dv.buffer, dv.byteOffset, dv.byteLength);
          if (bytes.length < 16) return;
          // Unknown model name: try BM2 first, then BM6.
          let r = await decodeBm(this.model, bytes.slice(0, 16));
          if (!r) { const other = this.model === 'bm2' ? 'bm6' : 'bm2'; r = await decodeBm(other, bytes.slice(0, 16)); if (r) this.model = other; }
          if (r) this.onReading?.({ ...r, at: Date.now() });
        } catch { /* ignore a bad frame */ }
      });
      this.onState?.('connected');
      // BM6 only answers when asked; asking a BM2 does no harm.
      const ask = async () => { try { const f = await bm6RequestFrame(); await this.client.write(deviceId, BM.service, BM.write, numbersToDataView([...f])); } catch { /* BM2 has no request characteristic */ } };
      ask(); clearInterval(this.timer); this.timer = setInterval(ask, 5000);
    } catch (e) { this.onState?.('error', e?.message || String(e)); throw e; }
  }
  async disconnect() {
    this.want = false; clearInterval(this.timer);
    if (this.deviceId) try { await this.client.disconnect(this.deviceId); } catch { /* already gone */ }
    this.onState?.('disconnected');
  }
}

/** Rough charge level for a 12 V battery from resting voltage. */
export function batteryPercent(v, type = 'lead') {
  const table = type === 'lithium'
    ? [[13.6, 100], [13.4, 99], [13.3, 90], [13.2, 70], [13.1, 40], [13.0, 30], [12.9, 20], [12.8, 17], [12.5, 14], [12.0, 9], [10.0, 0]]
    : [[12.73, 100], [12.62, 90], [12.5, 80], [12.37, 70], [12.24, 60], [12.1, 50], [11.96, 40], [11.81, 30], [11.66, 20], [11.51, 10], [10.5, 0]];
  if (v >= table[0][0]) return 100;
  for (let i = 1; i < table.length; i++) {
    const [v1, p1] = table[i - 1], [v2, p2] = table[i];
    if (v >= v2) return Math.round(p2 + ((v - v2) / (v1 - v2)) * (p1 - p2));
  }
  return 0;
}
