// NMEA 0183 parser for external GPS receivers (RMC + GGA → one fix per second).
const ck = (s) => { const star = s.lastIndexOf('*'); if (star < 0) return true; let x = 0; for (let i = 1; i < star; i++) x ^= s.charCodeAt(i); return x === parseInt(s.slice(star + 1, star + 3), 16); };
const deg = (v, h) => { if (!v) return null; const d = Math.floor(parseFloat(v) / 100); const m = parseFloat(v) - d * 100; const r = d + m / 60; return h === 'S' || h === 'W' ? -r : r; };

export class NmeaParser {
  constructor(onFix) { this.onFix = onFix; this.gga = null; this.lastT = 0; this.stats = { lines: 0, bad: 0, fixes: 0 }; }
  line(s) {
    this.stats.lines++;
    if (!s.startsWith('$') || !ck(s)) { this.stats.bad++; return; }
    const f = s.slice(0, s.lastIndexOf('*') > 0 ? s.lastIndexOf('*') : undefined).split(',');
    const type = f[0].slice(3);
    if (type === 'GGA') {
      const q = +f[6];
      this.gga = q > 0 ? { lat: deg(f[2], f[3]), lon: deg(f[4], f[5]), sats: +f[7], hdop: parseFloat(f[8]) || null, alt: f[9] !== '' ? parseFloat(f[9]) : null, at: Date.now() } : null;
    } else if (type === 'RMC') {
      if (f[2] !== 'A') return;
      const lat = deg(f[3], f[4]), lon = deg(f[5], f[6]);
      if (lat == null || lon == null) return;
      const g = this.gga && Date.now() - this.gga.at < 2500 ? this.gga : null;
      const fix = {
        lon, lat, alt: g?.alt ?? null,
        speed: f[7] !== '' ? parseFloat(f[7]) * 0.514444 : null,
        heading: f[8] !== '' ? parseFloat(f[8]) : null,
        // No accuracy in NMEA: estimate it from HDOP (about 5 m per unit for consumer receivers).
        acc: g?.hdop ? Math.max(3, g.hdop * 5) : 15,
        sats: g?.sats ?? null, t: Date.now(), source: 'usb',
      };
      this.stats.fixes++; this.onFix(fix);
    }
  }
}
