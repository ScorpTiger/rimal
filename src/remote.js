// Remote off switch.
// The owner edits remote-config.json in the GitHub repository (main branch). Every copy of Rimal
// from this version on reads it when online (at start, and every 6 hours), keeps the last copy for
// offline use, and switches off whatever it lists. Navigation, tracks and maps already on the
// phone always keep working: only the listed features stop.
//
// remote-config.json:
// {
//   "disabled": ["areaDownload"],          // feature ids, see FEATURES
//   "disabledBelow": { "weather": 4100 },  // feature off only for app versions below this versionCode
//   "minVersionCode": 0,                    // older apps: all downloads stop and the user is asked to update
//   "message": "",                          // optional notice shown once to every user
//   "imageryOff": ["custom"]                 // satellite imagery sources to switch off
// }
import * as store from './storage.js';
import { netJSON } from './tiles.js';

export const FEATURES = {
  areaDownload: 'Downloading map areas',
  mapUpdates: 'Map downloads and updates',
  weather: 'Weather',
  convoy: 'Convoy',
  appUpdate: 'In-app updates',
  customImagery: 'Custom imagery address',
  imagery: 'This imagery source',
};
// Features that fetch data; all of them stop when the app is older than minVersionCode.
const DOWNLOADS = new Set(['areaDownload', 'mapUpdates', 'customImagery']);

let cfg = { disabled: [], disabledBelow: {}, minVersionCode: 0, message: '', imageryOff: [] };
let versionCode = 0;
let fetchedAt = 0;

function clean(c) {
  const arr = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === 'string') : []);
  return {
    disabled: arr(c?.disabled),
    disabledBelow: c?.disabledBelow && typeof c.disabledBelow === 'object' ? c.disabledBelow : {},
    minVersionCode: Number(c?.minVersionCode) || 0,
    message: typeof c?.message === 'string' ? c.message.slice(0, 600) : '',
    imageryOff: arr(c?.imageryOff),
  };
}

export const configUrl = (repo) => `https://raw.githubusercontent.com/${repo}/main/remote-config.json`;

/** Load the last saved copy (works offline). */
export async function init(appVersionCode) {
  versionCode = Number(appVersionCode) || 0;
  const saved = await store.get('kv', 'remoteConfig').catch(() => null);
  if (saved) { cfg = clean(saved.cfg); fetchedAt = saved.at || 0; }
  return cfg;
}

/** Fetch the latest copy when online. Returns true when something changed. */
export async function refresh(repo) {
  if (!repo) return false;
  let c;
  try { c = await netJSON(configUrl(repo) + `?t=${Math.floor(Date.now() / 300000)}`, 15000); } catch { return false; }
  if (!c || typeof c !== 'object') return false;
  const next = clean(c);
  const changed = JSON.stringify(next) !== JSON.stringify(cfg);
  cfg = next; fetchedAt = Date.now();
  await store.put('kv', { cfg, at: fetchedAt }, 'remoteConfig').catch(() => {});
  return changed;
}

export const tooOld = () => !!(versionCode && cfg.minVersionCode && versionCode < cfg.minVersionCode);

/** Is this feature switched off? */
export function isOff(id) {
  if (cfg.disabled.includes(id)) return true;
  const below = Number(cfg.disabledBelow?.[id]) || 0;
  if (below && versionCode && versionCode < below) return true;
  return DOWNLOADS.has(id) && tooOld();
}
export const imageryOff = (sourceId) => cfg.imageryOff.includes(sourceId) || (sourceId === 'custom' && isOff('customImagery'));

/** Text explaining why a feature is off. */
export function reason(id) {
  if (DOWNLOADS.has(id) && tooOld() && !cfg.disabled.includes(id)) return 'This version of Rimal is too old for downloads. Please update the app (Settings & tools → App update).';
  return `${FEATURES[id] || 'This feature'} has been switched off by the Rimal owner.${cfg.message ? ' ' + cfg.message : ''}`;
}

export const message = () => cfg.message;
export const state = () => ({ ...cfg, versionCode, fetchedAt, tooOld: tooOld() });
