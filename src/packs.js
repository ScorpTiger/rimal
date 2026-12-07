import { native } from './native.js';
// Offline map packs + automatic updates.
// Packs are published as GitHub releases (see .github/workflows/build-packs.yml):
//   tag  pack-<kind>-<YYYYMMDD>   asset  ksa-<kind>.pmtiles  (or ksa-poi.json)
// kind = map | terrain | satellite | poi
// The newest two versions of every pack are kept on the device: if the new one is damaged or missing an area,
// the previous one is still there and is used automatically.
import { Capacitor, CapacitorHttp } from '@capacitor/core';
import { Filesystem, Directory } from '@capacitor/filesystem';
import { FileTransfer } from '@capacitor/file-transfer';
import * as store from './storage.js';

export const KINDS = { map: 'Street & track map', terrain: 'Terrain (3D, hillshade, contours)', satellite: 'Satellite overview (zoom 10)', poi: 'Places & POIs (search)', routing: 'Road directions (turn-by-turn on roads)' };
const REGIONS = { nw: 'north-west', ne: 'north-east', sw: 'south-west', se: 'south-east' };
// Regions outside Saudi Arabia: key "<region>/<kind>", file "<region>-<kind>-<YYYYMMDD>.<ext>" (see build-regions.yml).
const REGION_NAMES = {};
export function setRegionNames(list) { for (const r of list || []) REGION_NAMES[r.id] = r.name; }
export const regionOfKey = (key) => (key.includes('/') ? key.split('/')[0] : 'ksa');
const RFILE = /^([a-z]{2}(?:_[a-z0-9]+)?)-(map|terrain|satellite|routing)-(\d{8})/;
/** Human label for a pack key such as "map", "satellite-nw" or "us_texas/map". */
export function label(key) {
  if (key.includes('/')) { const [r, k] = key.split('/'); return `${REGION_NAMES[r] || r}: ${(KINDS[k] || k).replace(/ \(zoom 10\)/, '')}`; }
  const [kind, region] = key.split('-');
  if (kind === 'satellite' && region) return `Satellite, ${REGIONS[region] || region} KSA (zoom 13)`;
  return KINDS[kind] || key;
}
/** Pack key from a stored file name: ksa-satellite-nw-20261124.pmtiles → satellite-nw */
export const keyOfFile = (name, kind) => (RFILE.test(name) && !/^ksa-/.test(name) ? `${name.match(RFILE)[1]}/${name.match(RFILE)[2]}` : /^ksa-/.test(name) ? name.replace(/^ksa-/, '').replace(/\.(pmtiles|json|rrt)$/i, '').replace(/-\d{8}.*$/, '').replace(/^vector$/, 'map') : kind === 'vector' ? 'map' : kind);
export const KEEP_VERSIONS = 2;

export const versionOf = (name) => (name.match(/(\d{8})/) || [])[1] || '00000000';
export function kindOfFile(name, meta = {}) {
  const n = name.toLowerCase();
  if (meta.rimal_kind) return meta.rimal_kind;
  const rf = n.match(RFILE);
  if (rf && rf[1] !== 'ksa') return rf[2] === 'map' ? 'vector' : rf[2];
  if (/\.rrt$/.test(n) || /routing/.test(n)) return 'routing';
  if (/terrain|dem|elev/.test(n)) return 'terrain';
  if (/sat|imagery|aerial|ortho/.test(n)) return 'satellite';
  return null; // decided from the tile type by the caller
}

function headers(token, binary) {
  const h = { Accept: binary ? 'application/octet-stream' : 'application/vnd.github+json' };
  if (token) h.Authorization = `Bearer ${token}`;
  return h;
}

/** The list of map regions (regions-index.json, rebuilt with the packs). Cached for offline use. */
export async function fetchIndex(repo) {
  const url = `https://github.com/${repo}/releases/download/packs-index/regions-index.json`;
  let data;
  if (Capacitor.isNativePlatform()) {
    const r = await CapacitorHttp.get({ url, responseType: 'json', connectTimeout: 20000, readTimeout: 30000 });
    if (r.status !== 200) throw new Error('HTTP ' + r.status);
    data = typeof r.data === 'string' ? JSON.parse(r.data) : r.data;
  } else {
    const r = await fetch(url);
    if (!r.ok) throw new Error('HTTP ' + r.status);
    data = await r.json();
  }
  if (!data?.regions) throw new Error('region list unreadable');
  await store.put('kv', data, 'regionsIndex');
  setRegionNames(data.regions);
  return data;
}
export async function cachedIndex() {
  const d = await store.get('kv', 'regionsIndex').catch(() => null);
  if (d?.regions) setRegionNames(d.regions);
  return d?.regions ? d : null;
}
/** Region containing a point: inside its outline, the smallest one wins. */
export function regionAt(index, lon, lat) {
  const inside = (ring) => { let c = false; for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) { const [xi, yi] = ring[i], [xj, yj] = ring[j]; if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) c = !c; } return c; };
  const polys = (g) => (g?.type === 'Polygon' ? [g.coordinates] : g?.type === 'MultiPolygon' ? g.coordinates : []);
  let best = null, bestA = Infinity;
  for (const r of index?.regions || []) {
    const b = r.bbox; if (!b || lon < b[0] || lon > b[2] || lat < b[1] || lat > b[3]) continue;
    if (r.poly && !polys(r.poly).some((p) => inside(p[0]))) continue;
    const a = (b[2] - b[0]) * (b[3] - b[1]);
    if (a < bestA) { best = r; bestA = a; }
  }
  return best;
}
/** Every pack file of the index as download items, keyed like installed files. */
export function remoteFromIndex(index) {
  const out = {};
  for (const r of index?.regions || []) {
    for (const [k, p] of Object.entries(r.packs || {})) {
      const key = r.id === 'ksa' ? k : `${r.id}/${k}`;
      out[key] = { key, kind: k.split('-')[0], area: r.id, version: p.version, size: p.size, name: p.name, url: p.url };
    }
  }
  return out;
}

/** Ask GitHub which pack versions exist (the region index, or the release list before the first index). Newest per pack. */
export async function listRemote(repo, token) {
  if (!token) { try { return remoteFromIndex(await fetchIndex(repo)); } catch { /* no index yet: read the releases */ } }
  const r = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=100`, { headers: headers(token) });
  if (r.status === 404) throw new Error(token ? 'Repository not found' : 'Repository not found — if it is private, add an access token');
  if (!r.ok) throw new Error(`GitHub answered ${r.status}`);
  const releases = await r.json();
  const newest = {};
  for (const rel of releases) {
    const m = rel.tag_name.match(/^pack-(map|terrain|satellite|poi|routing)(?:-([a-z]{2}))?-(\d{8})/);
    if (!m || rel.draft) continue;
    const asset = rel.assets.find((a) => /\.(pmtiles|json|rrt)$/.test(a.name));
    if (!asset) continue;
    const [, kind, region, version] = m;
    const key = region ? `${kind}-${region}` : kind;
    if (!newest[key] || newest[key].version < version) {
      newest[key] = { key, kind, area: 'ksa', version, size: asset.size, name: asset.name, url: token ? asset.url : asset.browser_download_url, notes: rel.name, published: rel.published_at };
    }
  }
  return newest;
}

/** Download one pack version into on-device storage. Returns the stored file name. */
export async function download(item, token, onProgress, signal, opts = {}) {
  const ext = item.name.endsWith('.json') ? 'json' : item.name.endsWith('.rrt') ? 'rrt' : 'pmtiles';
  const file = item.area && item.area !== 'ksa' ? `${item.area}-${item.kind}-${item.version}.${ext}` : `ksa-${item.key || item.kind}-${item.version}.${ext}`;
  let stream;
  let cleanup = async () => {};
  if (Capacitor.isNativePlatform()) {
    // Native streaming download to app cache (no CORS, follows GitHub's redirect), then copy into app storage.
    const path = `dl/${file}`;
    await Filesystem.mkdir({ path: 'dl', directory: Directory.Cache, recursive: true }).catch(() => {});
    await Filesystem.deleteFile({ path, directory: Directory.Cache }).catch(() => {});
    const { uri } = await Filesystem.getUri({ path, directory: Directory.Cache });
    const h = await FileTransfer.addListener('progress', (p) => onProgress?.(0.9 * (p.bytes / (p.contentLength || item.size || 1)), p.bytes));
    try {
      await native.ensureDownloadPermission();
      await FileTransfer.downloadFile({ url: item.url, path: uri, progress: true, headers: headers(token, true), connectTimeout: 30000, readTimeout: 120000 });
    } finally { await h.remove(); }
    const res = await fetch(Capacitor.convertFileSrc(uri));
    if (!res.ok || !res.body) throw new Error('could not read the downloaded file');
    stream = res.body;
    cleanup = async (ok) => {
      // Android Auto keeps its own copy of the street map: hand the finished file over instead of deleting it.
      if (ok && opts.keepForCar && item.kind === 'map') { try { await native.carAdoptMap(uri); return; } catch { /* fall through */ } }
      await Filesystem.deleteFile({ path, directory: Directory.Cache }).catch(() => {});
    };
  } else {
    const r = await fetch(item.url, { headers: token ? headers(token, true) : {}, signal });
    if (!r.ok) throw new Error(`Download failed (${r.status})`);
    stream = r.body;
  }
  let ok = false;
  try {
    if (ext === 'json') {
      const text = await new Response(stream).text();
      const data = JSON.parse(text);
      await store.put('kv', { version: item.version, data }, `poi:${item.version}`);
    } else {
      await store.writeStreamToOPFS(file, stream, Capacitor.isNativePlatform() ? 0 : item.size, (p) => onProgress?.(Capacitor.isNativePlatform() ? 0.9 + 0.1 * p : p));
    }
    ok = true;
  } finally { await cleanup(ok); }
  return file;
}

/** Delete all but the newest KEEP_VERSIONS files of each kind. `files` = [{name, kind}] */
export async function prune(files) {
  // Group by pack (kind + region), so each regional satellite pack keeps its own previous version.
  const byKind = {};
  for (const f of files) if (f.kind) (byKind[keyOfFile(f.name, f.kind)] ||= []).push(f);
  const removed = [];
  for (const list of Object.values(byKind)) {
    list.sort((a, b) => versionOf(b.name).localeCompare(versionOf(a.name)));
    for (const f of list.slice(KEEP_VERSIONS)) {
      if (!/\d{8}/.test(f.name)) continue; // never auto-delete files the user imported by hand
      await store.deleteMapFile(f.name); removed.push(f.name);
    }
  }
  // POI versions live in IndexedDB
  const kv = await store.getAllKeys('kv');
  const pois = kv.filter((k) => String(k).startsWith('poi:')).sort().reverse();
  for (const k of pois.slice(KEEP_VERSIONS)) { await store.del('kv', k); removed.push(k); }
  return removed;
}

export async function latestPOI() {
  const keys = (await store.getAllKeys('kv')).filter((k) => String(k).startsWith('poi:')).sort().reverse();
  for (const k of keys) { const v = await store.get('kv', k); if (v?.data?.length) return v; }
  return null;
}

export function connectionOk(policy) {
  if (policy === 'off') return false;
  if (navigator.onLine === false) return false;
  const c = navigator.connection;
  if (policy === 'wifi' && c && c.type && ['cellular', 'bluetooth', 'wimax'].includes(c.type)) return false;
  if (c && c.saveData && policy === 'wifi') return false;
  return true;
}
