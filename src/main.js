import { buildReport, summary as reportSummary, noteFix, noteGpsError } from './diagnostics.js';
import * as maplibregl from 'maplibre-gl';
import 'maplibre-gl/dist/maplibre-gl.css';
import { Protocol, PMTiles, FileSource, TileType } from 'pmtiles';
import { layers as basemapLayers, namedFlavor } from '@protomaps/basemaps';
// Country and state border lines are left out everywhere: borders are disputed in many places and some countries
// penalise maps that draw them differently from the official map. An off-road map does not need them.
const pmLayers = (...a) => basemapLayers(...a).filter((l) => !l.id.startsWith('boundaries'));
import mlcontour from 'maplibre-contour';
import './style.css';
import * as store from './storage.js';
import * as tiles from './tiles.js';
import * as packs from './packs.js';
import * as remote from './remote.js';
import { shootingStar, milestone, passedMilestones, landmarkNear } from './goodies.js';
import { GPS } from './gps.js';
import { parseGPX, toGPX } from './gpx.js';
import { native } from './native.js';
import { Attitude, gaugeSVG } from './sensors.js';
import { VEHICLES, HIKERS, COLORS, vehicleSVG, hikerSVG, markerFor } from './vehicle.js';
import * as act from './activity.js';
import { RoadMatcher, BiasLearner } from './matcher.js';
import { writePMTiles } from './pmwriter.js';
import { RoadRouter } from './router.js';
import { BatteryMonitor, batteryPercent, bleInit, BleClient } from './ble.js';
import { Convoy } from './mesh.js';
import { NmeaParser } from './nmea.js';
import { planNight, nextNights } from './stars.js';
import { fuelStats, rangeFrom, defaultChecklist, filesFromZip } from './triptools.js';
import { sunTimes, hhmm, weather, WX, POI_CATS, setPOIs, poiCount, nearest, search as poiSearch, poiGeoJSON, profileSVG } from './extras.js';
import {
  distance, bearing, destination, cardinal, fmtDist, fmtSpeed, speedUnit, fmtAlt, fmtDuration, fmtCoord,
  parseCoord, locateOnRoute, cumulative, pointAlong, pathLength,
} from './geo.js';

const $ = (id) => document.getElementById(id);
act.install(); // start the activity recorder before anything else can go wrong
const esc = (s) => String(s ?? '').replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' })[c]);
const TRACK_COLORS = ['#ff5a1f', '#2f9bff', '#c04cff', '#18b37e', '#ffd60a', '#ff3b8d', '#00c2d6'];
const TRACK_PICK = [...TRACK_COLORS, '#e5000b', '#00e5ff', '#ffffff', '#111111'];

let S; // settings
const state = {
  fix: null,
  follow: true,
  tracks: [],      // trips, routes, imports
  waypoints: [],
  areas: [],
  rec: { active: false, paused: false, points: [], segStarts: [0], dist: 0, moving: 0, max: 0, ascent: 0, start: null, continueId: null },
  nav: null,
  maps: {},        // file name -> meta { name, kind: vector|satellite|terrain, version, ... }
  plan: null,      // { mode: 'route'|'measure', points: [] }
  ground: null,    // terrain elevation under the car
  update: { busy: false, msg: '' },
  alerts: {},      // de-duplication of one-shot alerts
  weather: null,
};

/* =========================================================
   Map + data sources
   ========================================================= */
const BASE = new URL('.', location.href).href; // works for https://localhost/ (Android) and capacitor://localhost (iOS)
maplibregl.setWorkerUrl(`${BASE}maplibre-gl-worker.js`);
const pmProtocol = new Protocol({ metadata: true });
maplibregl.addProtocol('pmtiles', pmProtocol.tile);
maplibregl.addProtocol('rimal', tiles.protocol());

// Contour lines are computed on the device from the same terrain tiles (works offline).
const demSource = new mlcontour.DemSource({ url: 'rimal://dem/{z}/{x}/{y}', encoding: 'terrarium', maxzoom: 12, worker: false });
demSource.manager = new mlcontour.LocalDemManager({
  demUrlPattern: 'rimal://dem/{z}/{x}/{y}', cacheSize: 100, encoding: 'terrarium', maxzoom: 12, timeoutMs: 20000,
  getTile: async (url) => {
    const [, , , z, x, y] = url.split('/');
    const r = await tiles.getTile('dem', +z, +x, +y);
    if (!r) throw new Error('no dem');
    return { data: new Blob([r.data], { type: 'image/png' }) };
  },
});
demSource.setupMaplibre(maplibregl);

let map, meMarker;

function hybridize(lyr) {
  // Keep only roads and labels from the vector map, recoloured to read on top of imagery.
  const out = [];
  for (const l of lyr) {
    if (l.type === 'symbol') {
      // Lite mode: only place names and road names — POI/building/water labels cost the most to draw.
      if (S.lite && !(l.id.startsWith('places') || l.id.startsWith('roads'))) continue;
      out.push({ ...l, paint: { ...l.paint, 'text-color': '#ffffff', 'text-halo-color': 'rgba(0,0,0,0.85)', 'text-halo-width': 1.6 } });
    } else if (l.type === 'line' && l.id.startsWith('roads')) {
      if (l.id.includes('rail') || l.id.includes('runway') || l.id.includes('taxiway')) continue;
      const casing = l.id.includes('casing');
      let color = '#f6f1e7';
      if (l.id.includes('highway')) color = '#ffc85c';
      else if (l.id.includes('major')) color = '#ffe8b0';
      else if (l.id.includes('other')) color = '#ffb070';
      out.push({ ...l, paint: { ...l.paint, 'line-color': casing ? 'rgba(0,0,0,0.55)' : color, 'line-opacity': casing ? 0.6 : 0.9 } });
    }
  }
  return out;
}

function buildStyle() {
  const base = S.baseMap && state.maps[S.baseMap] ? S.baseMap : null;
  const satMax = Math.max(tiles.satSource().maxzoom, tiles.packMaxZoom('sat'));
  const sources = {
    sat: { type: 'raster', tiles: ['rimal://sat/{z}/{x}/{y}'], tileSize: 256, maxzoom: satMax, attribution: tiles.satSource().attribution },
    dem: { type: 'raster-dem', tiles: ['rimal://dem/{z}/{x}/{y}'], tileSize: 256, maxzoom: 12, encoding: 'terrarium', attribution: tiles.DEM_SOURCE.attribution },
    dem3d: { type: 'raster-dem', tiles: ['rimal://dem/{z}/{x}/{y}'], tileSize: 256, maxzoom: 12, encoding: 'terrarium' },
    contours: { type: 'vector', tiles: [demSource.contourProtocolUrl({ multiplier: 1, thresholds: { 10: [100, 500], 11: [50, 250], 12: [20, 100], 13: [10, 50], 15: [5, 25] }, elevationKey: 'ele', levelKey: 'level', contourLayer: 'contours' })], maxzoom: 15 },
  };
  let vector = [];
  if (base) {
    sources.protomaps = { type: 'vector', url: `pmtiles://${base}`, attribution: '© <a href="https://openstreetmap.org/copyright">OpenStreetMap contributors</a>' };
    vector = pmLayers('protomaps', namedFlavor(S.night ? 'dark' : 'light'), { lang: S.lang });
    for (const l of vector) {
      if (l.id === 'roads_other') l.paint = { ...l.paint, 'line-color': S.night ? '#a5703f' : '#9a5b22', 'line-width': ['interpolate', ['exponential', 1.6], ['zoom'], 12, 0.8, 18, 5] };
    }
  }
  const hill = { id: 'hillshade', type: 'hillshade', source: 'dem', paint: { 'hillshade-exaggeration': S.mapMode === 'topo' ? 0.5 : 0.25, 'hillshade-shadow-color': '#3b2a18', 'hillshade-highlight-color': '#fff6e5', 'hillshade-illumination-anchor': 'map' } };
  const contourLines = { id: 'contours', type: 'line', source: 'contours', 'source-layer': 'contours', paint: { 'line-color': S.mapMode === 'topo' && !S.night ? 'rgba(120,70,20,0.55)' : 'rgba(255,240,210,0.55)', 'line-width': ['match', ['get', 'level'], 1, 1.3, 0.6] } };
  const contourLabels = { id: 'contour-labels', type: 'symbol', source: 'contours', 'source-layer': 'contours', filter: ['>', ['get', 'level'], 0], layout: { 'symbol-placement': 'line', 'text-size': 11, 'text-field': ['concat', ['number-format', ['get', 'ele'], {}], ' m'], 'text-font': ['Noto Sans Regular'] }, paint: { 'text-color': S.mapMode === 'topo' && !S.night ? '#7a4a1c' : '#fff3dc', 'text-halo-color': S.mapMode === 'topo' && !S.night ? '#fff' : '#000', 'text-halo-width': 1 } };
  const satLayer = { id: 'satellite', type: 'raster', source: 'sat', paint: { 'raster-opacity': S.satOpacity, 'raster-fade-duration': 150,
    // Zoomed in past the imagery's own detail (magnified view): add a little contrast so tracks and edges stand out.
    'raster-contrast': ['interpolate', ['linear'], ['zoom'], satMax, 0, satMax + 2, 0.12, satMax + 5, 0.2], 'raster-saturation': ['interpolate', ['linear'], ['zoom'], satMax, 0, satMax + 4, 0.1] } };

  let lyr;
  const bg = { id: 'background', type: 'background', paint: { 'background-color': S.night ? '#141414' : '#2b261f' } };
  if (S.mapMode === 'topo' && base) {
    lyr = vector;
    const at = lyr.findIndex((l) => l.id === 'landuse_pedestrian');
    const extra = [];
    if (S.hillshade) extra.push(hill);
    if (S.contours) extra.push(contourLines);
    lyr.splice(at > 0 ? at : 1, 0, ...extra);
    if (S.contours) lyr.push(contourLabels);
  } else {
    lyr = [bg, satLayer];
    if (S.hillshade) lyr.push(hill);
    if (S.contours) lyr.push(contourLines);
    if (S.mapMode !== 'satellite' && base) lyr.push(...hybridize(vector));
    if (S.contours) lyr.push(contourLabels);
  }

  // Desert tracks from OpenStreetMap (highway=track), drawn bright so they stand out on the imagery.
  if (base && S.highlightTracks && S.mapMode !== 'satellite') {
    lyr.push({ id: 'desert-tracks', type: 'line', source: 'protomaps', 'source-layer': 'roads', minzoom: 9,
      filter: ['==', ['get', 'kind_detail'], 'track'],
      layout: { 'line-cap': 'round' },
      paint: { 'line-color': '#ff8a00', 'line-opacity': 0.95, 'line-dasharray': [2, 1.2], 'line-width': ['interpolate', ['linear'], ['zoom'], 9, 1, 13, 2.2, 17, 4.5] } });
  }
  const empty = { type: 'FeatureCollection', features: [] };
  Object.assign(sources, {
    fuel: { type: 'geojson', data: empty }, saved: { type: 'geojson', data: empty }, plan: { type: 'geojson', data: empty },
    navroute: { type: 'geojson', data: empty }, navline: { type: 'geojson', data: empty }, current: { type: 'geojson', data: empty },
    pois: { type: 'geojson', data: empty }, wpts: { type: 'geojson', data: empty },
    convoy: { type: 'geojson', data: empty }, photos: { type: 'geojson', data: empty }, qibla: { type: 'geojson', data: empty },
  });
  const halo = S.mapMode === 'topo' && !S.night ? '#fff' : '#000';
  const txt = S.mapMode === 'topo' && !S.night ? '#1b1208' : '#fff';
  lyr.push(
    { id: 'fuel', type: 'line', source: 'fuel', paint: { 'line-color': ['get', 'color'], 'line-width': 3, 'line-dasharray': [3, 2] } },
    { id: 'saved-casing', type: 'line', source: 'saved', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#000', 'line-opacity': 0.4, 'line-width': ['interpolate', ['linear'], ['zoom'], 8, 4, 16, 9] } },
    { id: 'saved', type: 'line', source: 'saved', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': ['get', 'color'], 'line-width': ['interpolate', ['linear'], ['zoom'], 8, 2.5, 16, 6], 'line-dasharray': ['case', ['==', ['get', 'kind'], 'route'], ['literal', [2, 1]], ['==', ['get', 'hike'], true], ['literal', [0.01, 2]], ['literal', [1, 0]]] } },
    { id: 'plan-line', type: 'line', source: 'plan', filter: ['==', ['geometry-type'], 'LineString'], paint: { 'line-color': '#00e5ff', 'line-width': 4, 'line-dasharray': [2, 1] } },
    { id: 'plan-pts', type: 'circle', source: 'plan', filter: ['==', ['geometry-type'], 'Point'], paint: { 'circle-radius': 8, 'circle-color': '#00e5ff', 'circle-stroke-color': '#000', 'circle-stroke-width': 2 } },
    { id: 'navroute-case', type: 'line', source: 'navroute', layout: { 'line-cap': 'round', 'line-join': 'round', visibility: S.trackFocus ? 'visible' : 'none' }, paint: { 'line-color': '#fff', 'line-opacity': 0.9, 'line-width': ['interpolate', ['linear'], ['zoom'], 12, 9, 18, 22] } },
    { id: 'navroute', type: 'line', source: 'navroute', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#ff00d4', 'line-opacity': 0.75, 'line-width': ['interpolate', ['linear'], ['zoom'], 8, 5, 16, 12] } },
    { id: 'navroute-arrows', type: 'symbol', source: 'navroute', layout: { visibility: S.trackFocus ? 'visible' : 'none', 'symbol-placement': 'line', 'symbol-spacing': 70, 'text-field': '›', 'text-font': ['Noto Sans Medium'], 'text-size': ['interpolate', ['linear'], ['zoom'], 12, 18, 18, 34], 'text-keep-upright': false, 'text-allow-overlap': true, 'text-ignore-placement': true }, paint: { 'text-color': '#fff', 'text-halo-color': '#7a0066', 'text-halo-width': 1.5 } },
    { id: 'navline', type: 'line', source: 'navline', paint: { 'line-color': '#ff00d4', 'line-width': 3, 'line-dasharray': [2, 2] } },
    { id: 'current-casing', type: 'line', source: 'current', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#fff', 'line-width': ['interpolate', ['linear'], ['zoom'], 8, 5, 16, 10], 'line-opacity': S.activity === 'hike' ? 0 : 1 } },
    { id: 'current', type: 'line', source: 'current', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': S.activity === 'hike' ? '#ff7a00' : '#e5000b', 'line-width': ['interpolate', ['linear'], ['zoom'], 8, S.activity === 'hike' ? 4 : 3, 16, S.activity === 'hike' ? 8 : 6], ...(S.activity === 'hike' ? { 'line-dasharray': [0.01, 2] } : {}) } },
    { id: 'qibla', type: 'line', source: 'qibla', paint: { 'line-color': '#1fbf6a', 'line-width': 4, 'line-dasharray': [3, 2] } },
    { id: 'rimal-pois', type: 'circle', source: 'pois', minzoom: 9, paint: { 'circle-radius': ['interpolate', ['linear'], ['zoom'], 9, 3, 15, 7], 'circle-color': ['get', 'color'], 'circle-stroke-color': '#fff', 'circle-stroke-width': 1.5 } },
    { id: 'rimal-pois-label', type: 'symbol', source: 'pois', minzoom: 12, layout: { 'text-field': ['get', 'name'], 'text-font': ['Noto Sans Regular'], 'text-size': 12, 'text-offset': [0, 1], 'text-anchor': 'top', 'text-optional': true }, paint: { 'text-color': txt, 'text-halo-color': halo, 'text-halo-width': 1.5 } },
    { id: 'wpts-alert', type: 'circle', source: 'wpts', filter: ['>', ['get', 'alert'], 0], paint: { 'circle-radius': 14, 'circle-color': 'rgba(229,72,77,0.25)', 'circle-stroke-color': '#e5484d', 'circle-stroke-width': 2 } },
    { id: 'wpts', type: 'circle', source: 'wpts', paint: { 'circle-radius': 9, 'circle-color': ['get', 'color'], 'circle-stroke-color': '#fff', 'circle-stroke-width': 3 } },
    { id: 'wpts-label', type: 'symbol', source: 'wpts', layout: { 'text-field': ['get', 'name'], 'text-font': ['Noto Sans Medium'], 'text-size': 15, 'text-offset': [0, 1.3], 'text-anchor': 'top', 'text-optional': true }, paint: { 'text-color': txt, 'text-halo-color': halo, 'text-halo-width': 2 } },
    { id: 'photos', type: 'circle', source: 'photos', paint: { 'circle-radius': 8, 'circle-color': '#7c5cff', 'circle-stroke-color': '#fff', 'circle-stroke-width': 2.5 } },
    { id: 'convoy', type: 'circle', source: 'convoy', paint: { 'circle-radius': 11, 'circle-color': ['case', ['get', 'stale'], '#8a8a8a', '#00c2ff'], 'circle-stroke-color': '#fff', 'circle-stroke-width': 3 } },
    { id: 'convoy-label', type: 'symbol', source: 'convoy', layout: { 'text-field': ['get', 'label'], 'text-font': ['Noto Sans Medium'], 'text-size': 15, 'text-offset': [0, 1.4], 'text-anchor': 'top', 'text-allow-overlap': true }, paint: { 'text-color': txt, 'text-halo-color': halo, 'text-halo-width': 2 } },
  );
  return { version: 8, glyphs: `${BASE}assets/fonts/{fontstack}/{range}.pbf`, sprite: `${BASE}assets/sprites/${S.night ? 'dark' : 'light'}`, sources, layers: lyr };
}

function applyStyle() {
  map.setStyle(buildStyle(), { diff: false });
  map.once('style.load', () => { applyTerrain(); refreshOverlays(); });
  // Keep the map credits folded into the (i) button so they don't cover the map on phones.
  map.once('load', () => document.querySelectorAll('.maplibregl-compact-show').forEach((el) => el.classList.remove('maplibregl-compact-show')));
  updateNoMapHint();
}
function applyTerrain() {
  if (!map.isStyleLoaded()) return void map.once('idle', applyTerrain);
  if (S.terrain3d) { map.setTerrain({ source: 'dem3d', exaggeration: 1.5 }); if (map.getPitch() < 30) map.easeTo({ pitch: 60 }); }
  else { map.setTerrain(null); if (map.getPitch() > 0) map.easeTo({ pitch: 0 }); }
  $('b3d').classList.toggle('on', !!S.terrain3d);
}
function updateNoMapHint() {
  if (!state.engineOk) return;
  const hasStreetMap = Object.values(state.maps).some((m) => m.kind === 'vector');
  $('noMap').hidden = hasStreetMap || state.noMapDismissed;
  if (hasStreetMap || state.noMapDismissed) return;
  const busy = !!state.update.busy;
  const online = navigator.onLine !== false;
  const here = state.fix && state.index ? packs.regionAt(state.index, state.fix.lon, state.fix.lat) : null;
  // Chosen already but its street map is not on the device yet (waiting for Wi-Fi, or a download failed).
  const pending = !busy && [...wantedRegions()].length > 0;
  $('noMap').querySelector('h2').textContent = busy ? 'Downloading your maps' : pending ? 'Street map not downloaded yet' : 'Choose your offline maps';
  $('noMapDl').hidden = false;
  $('noMapDl').textContent = pending ? '⬇ Download now' : here && !wantedRegions().has(here.id) ? `⬇ Download ${here.name}` : '🌍 Choose regions';
  $('noMapDl').disabled = busy;
  $('noMapText').innerHTML = pending && online
    ? `You chose <b>${esc([...wantedRegions()].map(regionName).join(', '))}</b>, but its street &amp; track map is not on this device yet${S.autoUpdate === 'wifi' ? ' (downloads wait for Wi-Fi)' : ''}${state.update.lastError ? `. Last try: ${esc(state.update.lastError)}` : ''}. Tap <b>Download now</b>.`
    : busy
    ? 'Keep Rimal open while the maps download. GPS, trips and navigation already work.'
    : !online
      ? '<b>No internet on this screen.</b> Connect once to Wi-Fi or a hotspot to download the maps for where you drive. GPS, trips and navigation already work. The satellite view loads online and is kept for offline use.'
      : here
        ? `You are in <b>${esc(here.name)}</b>. Download its street map, terrain, satellite overview and road directions (${gb(Object.values(here.packs || {}).reduce((t, p) => t + (p.size || 0), 0))}, once). After that Rimal works with no internet at all.`
        : 'Pick the regions where you drive: Rimal downloads each one once, then works with no internet at all. Until then the satellite view loads online.';
  $('noMapProg').textContent = state.update.msg || state.update.lastError || '';
}

const src = (id) => map.getSource(id);
const fc = (features) => ({ type: 'FeatureCollection', features });
const line = (coords, props = {}) => ({ type: 'Feature', properties: props, geometry: { type: 'LineString', coordinates: coords.map((c) => [c[0], c[1]]) } });
function trackFeature(t) {
  const starts = t.segStarts && t.segStarts.length > 1 ? t.segStarts : null;
  if (!starts) return line(t.coords, { color: t.color, id: t.id, kind: t.kind || 'trip', hike: t.activity === 'hike' });
  const parts = starts.map((s, i) => t.coords.slice(s, starts[i + 1] ?? t.coords.length).map((c) => [c[0], c[1]])).filter((p) => p.length > 1);
  return { type: 'Feature', properties: { color: t.color, id: t.id, kind: t.kind || 'trip', hike: t.activity === 'hike' }, geometry: { type: 'MultiLineString', coordinates: parts } };
}
function circle(center, radius, n = 96) { const c = []; for (let i = 0; i <= n; i++) c.push(destination(center, (i * 360) / n, radius)); return c; }

function refreshOverlays() {
  if (!src('saved')) return;
  src('saved').setData(fc(S.showSavedTracks ? state.tracks.filter((t) => t.visible !== false).map(trackFeature) : []));
  const r = state.rec;
  src('current').setData(fc(currentFeatures(r)));
  src('wpts').setData(fc(S.showWaypoints ? state.waypoints.map((w) => ({ type: 'Feature', properties: { id: w.id, name: w.name, color: w.color || '#e8a33d', alert: w.alertRadius || 0 }, geometry: { type: 'Point', coordinates: [w.lon, w.lat] } })) : []));
  src('navroute').setData(fc(state.nav?.route ? [line(state.nav.route)] : []));
  src('pois').setData(S.showPois ? poiGeoJSON() : fc([]));
  refreshConvoy(); refreshPhotos();
  refreshPlan(); refreshFuelRing(); updateNavLine();
}
function updateNavLine() {
  const f = state.fix, n = state.nav;
  src('navline')?.setData(fc(f && n ? [line([[f.lon, f.lat], n.aim || n.target])] : []));
}

/* =========================================================
   Map files & packs (offline, versioned)
   ========================================================= */
async function registerMap(name) {
  const file = await store.getMapFile(name);
  if (!file) return null;
  if (/\.rrt$/i.test(name)) {
    // Road-directions pack: a road graph, not map tiles.
    const router = await new RoadRouter(file).open();
    const meta = { name, kind: 'routing', version: packs.versionOf(name), size: file.size, router, bounds: router.index.bbox };
    state.maps[name] = meta;
    return meta;
  }
  const pm = new PMTiles(new FileSource(file));
  const h = await pm.getHeader();
  let md = {};
  try { md = (await pm.getMetadata()) || {}; } catch { /* none */ }
  let kind = packs.kindOfFile(name, md);
  if (!kind) kind = h.tileType === TileType.Mvt ? 'vector' : md.encoding === 'terrarium' ? 'terrain' : 'satellite';
  if (kind === 'map') kind = 'vector';
  if (h.tileType === TileType.Mvt) pmProtocol.add(pm);
  const meta = { name, kind, version: packs.versionOf(name), minZoom: h.minZoom, maxZoom: h.maxZoom, bounds: [h.minLon, h.minLat, h.maxLon, h.maxLat], size: file.size, pm };
  state.maps[name] = meta;
  return meta;
}

async function loadMaps() {
  state.maps = {};
  for (const n of await store.listMapFiles()) {
    if (n.endsWith('.json')) continue;
    try { await registerMap(n); } catch (e) { console.warn('Map file unreadable, skipping', n, e); }
  }
  const byNewest = (k) => Object.values(state.maps).filter((m) => m.kind === k).sort((a, b) => b.version.localeCompare(a.version));
  // Vector base: the user's choice if it still opens, else the newest, else the previous (automatic fallback).
  // One street map and one road graph per region (Saudi Arabia, a US state, an Indian zone…): the newest of each.
  const newestPer = (k) => { const out = {}; for (const m of byNewest(k)) { const r = packs.regionOfKey(packs.keyOfFile(m.name, m.kind)); if (!out[r]) out[r] = m; } return Object.values(out); };
  state.regionMaps = newestPer('vector');
  state.routers = newestPer('routing');
  const vec = byNewest('vector');
  if (!S.baseMap || !state.maps[S.baseMap] || S.autoBase !== false) S.baseMap = (pickByPosition(state.regionMaps) || vec[0])?.name || null;
  state.router = (pickByPosition(state.routers) || state.routers[0])?.router || null;
  tiles.setPacks('sat', byNewest('satellite').map((m) => ({ name: m.name, pm: m.pm, minZoom: m.minZoom, maxZoom: m.maxZoom })));
  tiles.setPacks('dem', byNewest('terrain').map((m) => ({ name: m.name, pm: m.pm, minZoom: m.minZoom, maxZoom: m.maxZoom })));
  const poi = await packs.latestPOI();
  setPOIs(poi?.data || []);
  state.poiVersion = poi?.version || null;
}

/* ---------- regions: the pack that covers where you are ---------- */
function hereLL() {
  if (state.fix) return [state.fix.lon, state.fix.lat];
  if (map) { const c = map.getCenter(); return [c.lng, c.lat]; }
  return null;
}
// The installed pack whose area holds the current position (or map centre); the smallest area wins.
function pickByPosition(list) {
  const p = hereLL(); if (!p || !list?.length) return null;
  let best = null, bestA = Infinity;
  for (const m of list) {
    const b = m.bounds || m.router?.index?.bbox; if (!b) continue;
    if (p[0] < b[0] || p[0] > b[2] || p[1] < b[1] || p[1] > b[3]) continue;
    const a = (b[2] - b[0]) * (b[3] - b[1]);
    if (a < bestA) { best = m; bestA = a; }
  }
  return best;
}
// Driving or panning into another installed region switches the street map and road directions to it.
let regionCheckAt = 0;
function updateActiveRegion(force) {
  if (!force && Date.now() - regionCheckAt < 4000) return;
  regionCheckAt = Date.now();
  const r = pickByPosition(state.routers);
  if (r && r.router !== state.router) { state.router = r.router; act.log('data', `road directions: ${r.name}`); }
  if (S.autoBase === false || (state.regionMaps || []).length < 2) return;
  const m = pickByPosition(state.regionMaps);
  if (m && m.name !== S.baseMap) { S.baseMap = m.name; store.saveSetting('baseMap', S.baseMap); act.log('data', `street map: ${m.name}`); applyStyle(); }
}
// Regions the user has chosen to keep offline. Saudi Arabia counts as chosen when its maps are already installed.
function wantedRegions() {
  const set = new Set(S.regions || []);
  if (Object.values(state.maps).some((m) => /^ksa-/.test(m.name)) || state.poiVersion) set.add('ksa');
  return set;
}
const regionName = (id) => state.index?.regions?.find((r) => r.id === id)?.name || (id === 'ksa' ? 'Saudi Arabia' : id);

/* ---------- automatic updates ---------- */
async function checkUpdates(manual = false) {
  if (remote.isOff('mapUpdates')) { if (manual) toast(remote.reason('mapUpdates'), 7000); return; }
  if (state.update.busy) return manual && toast('Already updating…');
  if (!S.updateRepo) { if (manual) toast('Set the map update source first (Maps → Updates)'); return; }
  if (!manual && !packs.connectionOk(S.autoUpdate)) return;
  tiles.resetOnline(); // a slow satellite tile shouldn't block the update check
  if (!tiles.isOnline()) { if (manual) toast('No internet — keeping your current offline maps'); return; }
  state.update.busy = true; setUpdateMsg('Checking for map updates…');
  try {
    const remote = await packs.listRemote(S.updateRepo, S.updateToken);
    S.lastUpdateCheck = Date.now(); store.saveSetting('lastUpdateCheck', S.lastUpdateCheck);
    state.remote = remote;
    state.index = (await packs.cachedIndex()) || state.index;
    const wanted = wantedRegions();
    const installed = installedVersions();
    // A pack copied in by USB keeps the published file name (no date); it is the same file if the size matches.
    const sameFile = (r) => Object.values(state.maps).some((m) => m.version === '00000000' && packs.keyOfFile(m.name, m.kind) === r.key && m.size === r.size);
    // Packs the user switched off (e.g. far-away satellite regions on a small car screen) are left out.
    // Road directions are big and optional: ask once before the first download.
    if (wanted.has('ksa') && remote.routing && !installed.routing && !S.routingAsked) showRoutingOffer(remote.routing);
    // Only regions the user chose (Maps → Regions) are downloaded; nothing is fetched on a first start.
    const todo = Object.values(remote).filter((r) => wanted.has(r.area || 'ksa') && (!installed[r.key] || installed[r.key][0] < r.version) && !sameFile(r) && !(S.packSkip || []).includes(r.key) && (r.key !== 'routing' || S.routingAsked));
    if (!todo.length) { setUpdateMsg(''); if (manual) toast('Maps are up to date'); return; }
    let changed = false;
    for (const item of todo) {
      const label = packs.label(item.key);
      try {
        setUpdateMsg(`Downloading ${label} (${item.version})…`);
        const file = await packs.download(item, S.updateToken, (p) => setUpdateMsg(`Updating ${label}: ${Math.round(p * 100)}%`), undefined, { keepForCar: !!S.carMap && (item.area || 'ksa') === (S.carRegion || 'ksa') });
        if (item.kind !== 'poi') {
          const meta = await registerMap(file).catch(() => null);
          if (!meta) { await store.deleteMapFile(file); throw new Error('the downloaded file is damaged'); }
        }
        changed = true;
        toast(installed[item.key] ? `${label} updated to ${fmtVer(item.version)} — previous version kept as backup` : `${label} installed (${fmtVer(item.version)})`, 5000);
      } catch (e) {
        console.warn('Update failed', item.kind, e?.message || e);
        state.update.lastError = `${item.kind}: ${e?.message || e}`;
        toast(`${label} update failed (${e.message}). Your current version is still in use.`, 6000);
      }
    }
    if (changed) {
      await packs.prune(Object.values(state.maps).map((m) => ({ name: m.name, kind: m.kind })));
      await loadMaps(); applyStyle(); updateNoMapHint();
      if (!$('sheet').hidden && $('sheetTitle').textContent === 'Map regions') regionSheet();
    }
  } catch (e) {
    console.warn('Update check failed', e?.message || e);
    state.update.lastError = String(e?.message || e);
    if (manual) toast(`Update check failed: ${e.message}`, 6000);
  } finally { state.update.busy = false; setUpdateMsg(''); updateNoMapHint(); if (!$('sheet').hidden && $('sheetTitle').textContent === 'Maps & layers') mapsSheet(); }
}
function installedVersions() {
  const v = {};
  for (const m of Object.values(state.maps)) { const k = packs.keyOfFile(m.name, m.kind); (v[k] ||= []).push(m.version); }
  if (state.poiVersion) v.poi = [state.poiVersion];
  for (const k in v) v[k].sort().reverse();
  return v;
}
const fmtVer = (v) => (v && v !== '00000000' ? `${v.slice(6, 8)}/${v.slice(4, 6)}/${v.slice(0, 4)}` : 'imported');
let lastUpdLog = '', lastUpdAt = 0;
function setUpdateMsg(m) { const key = (m || '').replace(/[\d.,]+/g, '#'); if (m && (key !== lastUpdLog || Date.now() - lastUpdAt > 60000)) { lastUpdLog = key; lastUpdAt = Date.now(); act.log('update', m); } state.update.msg = m; const el = $('updState'); el.textContent = m; el.hidden = !m; updateNoMapHint(); }

/* =========================================================
   GPS, dashboard, sensors
   ========================================================= */
let usbLastAt = 0;
const gps = new GPS((f) => { if (f.source !== 'usb' && Date.now() - usbLastAt < 3000) return; onFix(f); }, (msg) => { noteGpsError(msg); act.log('gps', `error: ${msg}`); if (state.fix && !msg.includes('denied')) return; setGpsPill(msg.includes('denied') ? 'NO PERMISSION' : msg.includes('Waiting') ? 'SEARCHING GPS' : 'NO GPS', msg.includes('Waiting') ? 'weak' : ''); if (msg.includes('denied')) toast('Location permission denied — allow it in Android Settings → Apps → Rimal → Permissions', 8000); });
const attitude = new Attitude(onAttitude);
let staleTimer, lastGroundAt = 0, lastOdo = null;

function setGpsPill(text, cls) { const p = $('gpsState'); if (p.textContent !== text) act.log('gps', `status ${p.textContent || '—'} → ${text}`); p.textContent = text; p.className = 'pill ' + cls; }

/* ---------- GPS correction: snap to roads + self-learned bias ---------- */
const ROAD_KINDS = new Set(['highway', 'major_road', 'minor_road']);
const matcher = new RoadMatcher((lon, lat) => {
  const out = [];
  try {
    for (const f of map.querySourceFeatures('protomaps', { sourceLayer: 'roads' })) {
      const k = f.properties?.kind; if (!ROAD_KINDS.has(k) && !(S.snapTracks && (k === 'path' || k === 'other'))) continue;
      const g = f.geometry; const id = f.id ?? f.properties?.name ?? null;
      if (g.type === 'LineString') out.push({ coords: g.coordinates, id });
      else if (g.type === 'MultiLineString') for (const c of g.coordinates) out.push({ coords: c, id });
    }
  } catch { /* style reloading */ }
  return out;
});
let bias = null, biasSavedAt = 0;
function correctFix(f) {
  if (S.demoGps || !map) return f;
  bias ||= new BiasLearner(S.gpsBias);
  const raw = { lon: f.lon, lat: f.lat };
  let [lon, lat] = S.gpsLearn !== false ? bias.apply(f.lon, f.lat) : [f.lon, f.lat];
  let snapped = null;
  if (S.roadSnap !== false && map.getSource('protomaps') && map.getZoom() >= 12) {
    snapped = matcher.match(lon, lat, f.heading, f.speed, f.acc);
    if (snapped) {
      const b = bias.current();
      if (snapped.straight && f.speed > 3 && f.acc <= 50) bias.add(snapped.normal, snapped.offset + (b ? snapped.normal[0] * b[0] + snapped.normal[1] * b[1] : 0));
      lon = snapped.lon; lat = snapped.lat;
    }
  }
  if (Date.now() - biasSavedAt > 60000) { biasSavedAt = Date.now(); S.gpsBias = bias.toJSON(); store.saveSetting('gpsBias', S.gpsBias); }
  return { ...f, lon, lat, raw, snapped: !!snapped };
}
function gpsCorrectionText() {
  const b = bias?.current();
  if (!b) return 'Not learned yet — drive a few minutes on streets with turns.';
  const m = Math.hypot(b[0], b[1]); const dir = cardinal((Math.atan2(b[0], b[1]) * 180 / Math.PI + 360) % 360);
  return `This GPS is reading about <b>${Math.round(m)} m</b> off; Rimal moves fixes ${Math.round(m)} m ${dir} to correct it (learned ${Math.round((Date.now() - bias.at) / 60000)} min ago).`;
}

let lastGpsLog = 0;
function onFix(f) {
  if (state.regionMaps?.length > 1 || state.routers?.length > 1) updateActiveRegion();
  noteFix(f);
  f = correctFix(f);
  if (!state.fix || Date.now() - lastGpsLog > 15000) { lastGpsLog = Date.now(); act.log('gps', state.fix ? 'fix' : 'first fix', { lon: f.lon, lat: f.lat, rawLon: f.raw?.lon, rawLat: f.raw?.lat, snapped: f.snapped, bias: bias?.current()?.map(Math.round), acc: Math.round(f.acc), kmh: f.speed != null ? Math.round(f.speed * 3.6) : null, hdg: f.heading != null ? Math.round(f.heading) : null, alt: f.alt != null ? Math.round(f.alt) : null }); }
  else if (state.fix && f.t - state.fix.t > 10000) act.log('gps', `gap of ${Math.round((f.t - state.fix.t) / 1000)} s between fixes`, { acc: Math.round(f.acc) });
  if (!marks.firstFix) marks.firstFix = Math.round(performance.now());
  const wasFirst = !state.fix;
  state.fix = f;
  clearTimeout(staleTimer);
  staleTimer = setTimeout(() => { setGpsPill('GPS LOST', ''); meMarker?.getElement().classList.add('stale'); }, 12000);
  meMarker?.getElement().classList.remove('stale');
  setGpsPill(S.demoGps ? 'DEMO GPS' : f.acc <= 20 ? 'GPS OK' : 'GPS WEAK', S.demoGps ? 'weak' : f.acc <= 20 ? 'ok' : 'weak');

  if (!meMarker) {
    const el = document.createElement('div');
    [el.innerHTML, el.className] = markerFor(S);
    meMarker = new maplibregl.Marker({ element: el, rotationAlignment: 'map', pitchAlignment: 'map' }).setLngLat([f.lon, f.lat]).addTo(map);
  }
  meMarker.setLngLat([f.lon, f.lat]);
  if (f.heading != null) meMarker.setRotation(f.heading);

  // Odometer runs all the time (fuel range), not only while recording.
  if (f.acc <= 60) {
    if (lastOdo) { const d = distance(lastOdo, [f.lon, f.lat]); if (d > 5 && d < 2000) { S.odometer += d; lastOdo = [f.lon, f.lat]; } }
    else lastOdo = [f.lon, f.lat];
  }
  if (Date.now() - lastGroundAt > (S.lite ? 30000 : 5000)) {
    lastGroundAt = Date.now();
    tiles.elevationAt(f.lon, f.lat).then((e) => { state.ground = e; }).catch(() => {});
  }

  if (f.speed > 2 && f.heading != null) state.lastHeading = f.heading;
  recordFix(f);
  convoyTick(f);
  goodies(f);
  navigate(f);
  checkAlerts(f);
  updateDash();

  if (state.follow) {
    const opts = { center: [f.lon, f.lat], duration: 900, easing: (t) => t };
    if (wasFirst && map.getZoom() < 13) { opts.zoom = 15; opts.duration = 0; }
    const focus = S.trackFocus && state.nav && state.nav.kind !== 'goto';
    if (focus) { if (!state.focusZoomed) { opts.zoom = S.focusZoom || 18; state.focusZoomed = true; } opts.pitch = 0; }
    else state.focusZoomed = false;
    if ((S.headingUp || focus) && f.heading != null) { opts.bearing = f.heading; opts.padding = { top: map.getContainer().clientHeight * 0.35, bottom: 0, left: 0, right: 0 }; }
    else opts.padding = { top: 0, bottom: 0, left: 0, right: 0 };
    map.easeTo(opts);
  }
  if (wasFirst) setTimeout(() => refreshWeather(), 3000);
}

/* ---- configurable data fields ---- */
const FIELDS = {
  heading: { label: 'Heading', v: (f) => (f?.heading != null ? `${Math.round(f.heading)}° ${cardinal(f.heading)}` : '—') },
  altitude: { label: 'Altitude', v: (f) => fmtAlt(f?.alt, S.units) },
  ground: { label: 'Ground elev', v: () => fmtAlt(state.ground, S.units) },
  trip: { label: 'Trip', v: () => fmtDist(state.rec.dist, S.units) },
  pace: { label: 'Pace', v: () => { const r = state.rec; if (!r.active || r.dist < 50 || !r.moving) return '—'; const perKm = r.moving / (r.dist / (S.units === 'imperial' ? 1609.34 : 1000)); return `${Math.floor(perKm / 60)}:${String(Math.round(perKm % 60)).padStart(2, '0')} /${S.units === 'imperial' ? 'mi' : 'km'}`; } },
  qibla: { label: 'Qibla', v: () => (state.fix ? `${Math.round(qiblaBearing([state.fix.lon, state.fix.lat]))}°` : '—') },
  moving: { label: 'Moving time', v: () => fmtDuration(state.rec.moving) },
  avg: { label: 'Avg moving', v: () => `${fmtSpeed(state.rec.moving > 0 ? state.rec.dist / state.rec.moving : null, S.units)} ${speedUnit(S.units)}` },
  max: { label: 'Max speed', v: () => `${fmtSpeed(state.rec.max, S.units)} ${speedUnit(S.units)}` },
  odo: { label: 'Odometer', v: () => fmtDist(S.odometer, S.units) },
  acc: { label: 'GPS accuracy', v: (f) => (f ? `±${fmtDist(f.acc, S.units)}` : '—') },
  time: { label: 'Time', v: () => hhmm(new Date()) },
  sunrise: { label: 'Sunrise', v: (f) => (f ? hhmm(sunTimes(f.lon, f.lat).sunrise) : '—') },
  sunset: { label: 'Sunset', v: (f) => { if (!f) return '—'; const s = sunTimes(f.lon, f.lat).sunset; const left = (s - Date.now()) / 1000; return left > 0 && left < 4 * 3600 ? `${hhmm(s)} (${fmtDuration(left)})` : hhmm(s); } },
  pitch: { label: 'Pitch', v: () => (attitude.pitch == null ? '—' : `${Math.round(attitude.pitch)}°`) },
  roll: { label: 'Roll', v: () => (attitude.roll == null ? '—' : `${Math.round(attitude.roll)}°`) },
  fuel: { label: 'Fuel range', v: () => (S.fuelRange ? fmtDist(fuelLeft(), S.units) : 'set up') },
  dest: { label: 'To target', v: () => (state.nav ? $('navDist').textContent : '—') },
  eta: { label: 'ETA', v: () => (state.nav ? $('navEta').textContent : '—') },
  temp: { label: 'Temp', v: () => { const c = state.weather?.data?.current; return c ? `${Math.round(c.temperature_2m)}°C` : '—'; } },
  wind: { label: 'Wind / gusts', v: () => { const c = state.weather?.data?.current; return c ? `${Math.round(c.wind_speed_10m)}/${Math.round(c.wind_gusts_10m)} km/h` : '—'; } },
  battery: { label: 'Aux battery', v: () => (state.battery?.volts != null && Date.now() - state.battery.at < 120000 ? `${state.battery.volts.toFixed(2)} V` : S.batteryDevice ? 'no data' : 'set up') },
  convoy: { label: 'Convoy', v: () => { if (!S.convoyDevice) return 'set up'; const n = [...(convoy?.members.values() || [])].filter((m) => m.lat != null && Date.now() - m.at < 600000).length; return `${n} car${n === 1 ? '' : 's'}`; } },
  coords: { label: 'Position', v: (f) => (f ? fmtCoord(f.lon, f.lat, 'dd').replace(', ', ' ') : '—') },
};

function renderFields() {
  $('fields').innerHTML = S.fields.map((k, i) => `<button class="cell" data-slot="${i}"><label>${FIELDS[k]?.label || '—'}</label><b id="fv${i}">—</b></button>`).join('');
}
function updateDash() {
  const f = state.fix, u = S.units, r = state.rec;
  $('dSpeed').textContent = f ? fmtSpeed(f.speed, u) : '—';
  $('dSpeedUnit').textContent = speedUnit(u);
  S.fields.forEach((k, i) => { const el = $('fv' + i); if (el) el.textContent = FIELDS[k] ? FIELDS[k].v(f) : '—'; });
  $('dCoord').textContent = f ? fmtCoord(f.lon, f.lat, S.coordFormat) : '—';
  const rs = $('recState');
  rs.className = 'rec ' + (r.active ? (r.paused ? 'paused' : 'on') : 'idle');
  const tripName = r.continueId ? state.tracks.find((t) => t.id === r.continueId)?.name : null;
  rs.textContent = r.active ? (r.paused ? `Paused · ${fmtDist(r.dist, u)}` : `● ${tripName ? 'Continuing ' + tripName : 'Recording trip'} · ${fmtDist(r.dist, u)}`) : 'Not recording';
  $('bRec').classList.toggle('active', r.active && !r.paused);
  $('bRec').querySelector('span').textContent = r.active ? (r.paused ? 'Resume' : 'Trip ●') : 'Record';
}
function fieldPicker(slot) {
  openSheet('Choose data field', `<div class="chips">${Object.entries(FIELDS).map(([k, d]) => `<button class="btn ${S.fields[slot] === k ? 'primary' : ''}" data-a="pick" data-id="${k}">${d.label}</button>`).join('')}</div>`, {
    pick: (id) => { S.fields[slot] = id; store.saveSetting('fields', S.fields); renderFields(); updateDash(); closeSheet(); },
  });
}

/* ---- pitch & roll ---- */
let lastTiltBeep = 0;
function onAttitude(a) {
  $('tilt').hidden = !S.showTilt;
  $('tiltPitch').innerHTML = gaugeSVG(a.pitch, 'side', S.pitchWarn);
  $('tiltRoll').innerHTML = gaugeSVG(a.roll, 'rear', S.rollWarn);
  const bad = (a.pitch != null && Math.abs(a.pitch) >= S.pitchWarn) || (a.roll != null && Math.abs(a.roll) >= S.rollWarn);
  $('tilt').classList.toggle('warn', bad);
  if (bad && Date.now() - lastTiltBeep > 4000) { lastTiltBeep = Date.now(); beep(1, 1200); }
}
function tiltSheet() {
  const avail = attitude.available;
  openSheet('Pitch & roll', `
    <div class="gauges"><div>${gaugeSVG(attitude.pitch, 'side', S.pitchWarn)}<p>Pitch (nose up/down)</p></div><div>${gaugeSVG(attitude.roll, 'rear', S.rollWarn)}<p>Roll (side tilt)</p></div></div>
    ${avail ? '' : '<p class="note">No motion sensor reported by this head unit yet. If your unit has one, readings appear here automatically; otherwise pitch & roll need a phone-based or external sensor.</p>'}
    <p class="note">${attitude.cal?.auto ? 'Level was set automatically when Rimal started. ' : ''}Park on level ground and press <b>Calibrate</b> so the unit’s mounting angle reads as 0°. Works with the screen upright, tilted or flat.</p>
    <div class="btns" style="margin-bottom:14px"><button class="primary" data-a="cal">Level now (set 0°)</button><button class="btn" data-a="calreset">Reset calibration</button><button class="btn" data-a="toggle">${S.showTilt ? 'Hide' : 'Show'} gauges on map</button></div>
    <div class="field"><label>Pitch warning</label>${segHtml('pitchWarn', [[20, '20°'], [25, '25°'], [30, '30°'], [35, '35°'], [40, '40°']])}</div>
    <div class="field"><label>Roll warning</label>${segHtml('rollWarn', [[15, '15°'], [20, '20°'], [25, '25°'], [30, '30°'], [35, '35°']])}</div>`, {
    calreset: () => { attitude.setCalibration(null); S.tiltCal = null; store.saveSetting('tiltCal', null); act.log('data', 'pitch/roll calibration reset'); toast('Calibration cleared — Rimal levels itself again in a moment. Park level, then tap Level now for the most accurate zero.', 6000); setTimeout(tiltSheet, 1500); },
    cal: () => { if (!attitude.available) return toast('No motion sensor readings yet'); S.tiltCal = attitude.calibrate(); store.saveSetting('tiltCal', S.tiltCal); toast('Level set — this mounting now reads 0°'); tiltSheet(); },
    toggle: () => { setS('showTilt', !S.showTilt); $('tilt').hidden = !S.showTilt; tiltSheet(); },
    set: (id) => { const [k, v] = id.split(':'); setS(k, +v); tiltSheet(); },
  });
}

/* ---- alerts: speed, fuel, waypoint proximity, sunset ---- */
function once(key, ms = 600000) { const t = state.alerts[key]; if (t && Date.now() - t < ms) return false; state.alerts[key] = Date.now(); return true; }
function checkAlerts(f) {
  const kmh = (f.speed || 0) * 3.6;
  if (S.speedAlert && kmh > S.speedAlert + 2 && once('speed', 30000)) { alertBar(`SPEED ${Math.round(kmh)} km/h (limit ${S.speedAlert})`); beep(2); setTimeout(hideAlert, 5000); }
  for (const w of state.waypoints) {
    if (!w.alertRadius) continue;
    const d = distance([f.lon, f.lat], [w.lon, w.lat]);
    if (d < w.alertRadius && once('wp' + w.id, 15 * 60000)) { alertBar(`⚠ ${w.name} — ${fmtDist(d, S.units)} ahead`); beep(3); setTimeout(hideAlert, 9000); }
  }
  if (S.fuelRange) {
    const left = fuelLeft();
    const fuel = nearest([f.lon, f.lat], 'fuel', 1)[0];
    const need = fuel ? fuel[0] * 1.3 : null;
    if ((left < 60000 || (need && left < need + 20000)) && once('fuel', 20 * 60000)) {
      alertBar(`⛽ LOW RANGE · ${fmtDist(left, S.units)} left${fuel ? ` · nearest fuel ${fmtDist(fuel[0], S.units)}` : ''}`); beep(2); setTimeout(hideAlert, 10000);
    }
    refreshFuelRing();
  }
  const wx = state.weather?.data;
  if (S.heatWarn && wx && Date.now() - state.weather.at < 12 * 3600e3) {
    const hr = new Date().getHours(), now = wx.current?.temperature_2m, max = wx.daily?.temperature_2m_max?.[0];
    if ((now >= 45 || (max >= 47 && hr < 15)) && once('heat' + new Date().toDateString(), 6 * 3600e3)) {
      alertBar(`🌡 EXTREME HEAT ${Math.round(now)}°C now${max ? `, up to ${Math.round(max)}°C today` : ''} · keep revs low, watch coolant, carry extra water`); beep(2); setTimeout(hideAlert, 12000);
    }
  }
  if (S.sunsetWarn) {
    const s = sunTimes(f.lon, f.lat).sunset, left = s - Date.now();
    if (left > 0 && left < 45 * 60000 && once('sunset' + new Date().toDateString(), 86400000)) { alertBar(`☀ Sunset in ${Math.round(left / 60000)} min (${hhmm(s)})`, true); setTimeout(hideAlert, 8000); }
  }
}
const fuelLeft = () => Math.max(0, S.fuelRange * 1000 - (S.odometer - S.fuelSince));
function refreshFuelRing() {
  if (!src('fuel')) return;
  if (!S.fuelRange || !state.fix || !S.showFuelRing) return src('fuel').setData(fc([]));
  const c = [state.fix.lon, state.fix.lat], left = fuelLeft();
  src('fuel').setData(fc([line(circle(c, left / 2), { color: '#ffb020' }), line(circle(c, left), { color: '#e5484d' })]));
}
function fuelSheet() {
  const f = state.fix;
  const near = f ? nearest([f.lon, f.lat], 'fuel', 6) : [];
  openSheet('Fuel range', `
    <div class="field"><label>Range on a full tank</label><input type="number" id="fRange" inputmode="numeric" placeholder="e.g. 650" value="${S.fuelRange || ''}"></div>
    <div class="btns" style="margin-bottom:12px"><button class="primary" data-a="save">Save</button><button class="btn" data-a="fill">⛽ I just filled up</button><button class="btn" data-a="ring">${S.showFuelRing ? 'Hide' : 'Show'} range rings</button><button class="btn" data-a="log">🧾 Fuel log</button></div>
    ${S.fuelRange ? `<p><b>${fmtDist(fuelLeft(), S.units)}</b> left since last fill-up (${fmtDist(S.odometer - S.fuelSince, S.units)} driven). The orange ring is your <b>turn-back radius</b> (half the range), red is the full range — both as the crow flies.</p>` : '<p class="note">Enter your tank range to get a low-fuel alert, the distance to the nearest station, and point-of-no-return rings.</p>'}
    <h3>Nearest fuel</h3>
    ${near.length ? near.map(([d, p], i) => `<div class="row"><div class="grow"><div class="title">${esc(p[3] || p[4] || 'Fuel station')}</div><div class="sub">${fmtDist(d, S.units)} · ${Math.round(bearing([f.lon, f.lat], p))}°</div></div><button class="primary" data-a="go" data-id="${i}">➤</button></div>`).join('') : `<div class="empty">${poiCount() ? 'No fuel stations in the POI pack nearby' : 'Install the Places & POIs pack (Maps → Updates) to find fuel offline'}</div>`}`, {
    save: () => { setS('fuelRange', +$('fRange').value || 0); if (!S.fuelSince) setS('fuelSince', S.odometer); refreshFuelRing(); fuelSheet(); },
    fill: () => { setS('fuelSince', S.odometer); toast('Fuel range reset to full'); refreshFuelRing(); fuelSheet(); },
    ring: () => { setS('showFuelRing', !S.showFuelRing); refreshFuelRing(); fuelSheet(); },
    log: fuelLogSheet,
    go: (i) => { const p = near[+i][1]; closeSheet(); startGoto([p[0], p[1]], p[3] || 'Fuel'); },
  });
}

/* =========================================================
   Trips (track recording)
   ========================================================= */
const GAP_SECONDS = 120;      // a longer GPS gap starts a new segment (no straight line across it)
const GAP_METRES = 1000;      // …and so does a jump this large
function currentFeatures(r) {
  const starts = r.segStarts && r.segStarts.length ? r.segStarts : [0];
  return starts.map((s0, i) => r.points.slice(s0, starts[i + 1] ?? r.points.length)).filter((p) => p.length > 1).map((p) => line(p));
}
function recordFix(f) {
  const r = state.rec;
  const hike = S.activity === 'hike';
  if (f.acc > (hike ? 40 : 60)) return;
  // Right after the GPS wakes up the first positions can be far off: wait for a decent one.
  if (!state.gpsSettled) { if (f.acc > 50 && (state.goodFixes = 0) === 0) return; if ((state.goodFixes = (state.goodFixes || 0) + 1) < 3) return; state.gpsSettled = true; }
  if (r.autoHold && f.speed < 0.5) r.autoHold = false;
  if (!r.active && S.autoRecord && !hike && !r.autoHold && f.speed > 2.5) startRecording(true);
  if (!r.active || r.paused) return;
  const p = [+f.lon.toFixed(7), +f.lat.toFixed(7), f.alt != null ? +f.alt.toFixed(1) : null, f.t];
  const last = r.points[r.points.length - 1];
  r.segStarts ||= [0];
  if (last) {
    const d = distance(last, p);
    const dt = (p[3] - last[3]) / 1000;
    if (dt > GAP_SECONDS || (d > GAP_METRES && dt > 0 && d / dt > 70)) {
      r.segStarts.push(r.points.length); // new segment: don't draw or count a line across the gap
    } else {
      if (d < (hike ? Math.max(3, f.acc / 2) : S.minPointDist) && dt < 30) return;
      if (dt > 0 && d / dt > (hike ? 12 : 90)) return; // GPS glitch
      r.dist += d;
      if ((hike ? d / Math.max(dt, 1) > 0.3 : f.speed > 0.8) && dt < 120) r.moving += dt;
      if (p[2] != null && last[2] != null && p[2] > last[2]) r.ascent += p[2] - last[2];
    }
  }
  if (f.speed > r.max && f.speed < 90) r.max = f.speed;
  r.points.push(p);
  store.appendLive({ p, stats: { dist: r.dist, moving: r.moving, max: r.max, ascent: r.ascent, start: r.start, continueId: r.continueId, segStarts: r.segStarts } });
  src('current')?.setData(fc(currentFeatures(r)));
}

function startRecording(auto = false, continueId = null) {
  if (auto && S.continueTripId && state.tracks.some((t) => t.id === S.continueTripId)) continueId = S.continueTripId;
  act.log('rec', auto ? 'auto-record started (movement)' : 'recording started', { continueId });
  Object.assign(state.rec, { active: true, paused: false, points: [], segStarts: [0], dist: 0, moving: 0, max: 0, ascent: 0, start: Date.now(), continueId });
  const t = continueId && state.tracks.find((x) => x.id === continueId);
  toast(t ? `Continuing trip “${t.name}”` : auto ? 'Movement detected — recording a new trip' : 'Trip recording started');
  updateDash();
}

async function stopRecording(autoName = null) {
  const r = state.rec;
  act.log('rec', `recording stopped${autoName ? ' (auto-saved: ' + autoName + ')' : ''}`, { points: r.points.length, km: +(r.dist / 1000).toFixed(2), segments: r.segStarts?.length });
  if (r.points.length < 2) {
    Object.assign(r, { active: false, paused: false, points: [], autoHold: true });
    await store.liveClear(); refreshOverlays(); updateDash();
    return toast('Trip too short — discarded');
  }
  const stats = { dist: r.dist, moving: r.moving, max: r.max, ascent: r.ascent, duration: (r.points.at(-1)[3] - r.points[0][3]) / 1000 };
  const existing = r.continueId && state.tracks.find((t) => t.id === r.continueId);
  let t;
  if (existing) {
    t = existing;
    t.segStarts = t.segStarts || [0];
    const off = t.coords.length;
    for (const s0 of r.segStarts || [0]) t.segStarts.push(off + s0);
    t.coords = t.coords.concat(r.points);
    const s = t.stats || {};
    t.stats = { dist: (s.dist || 0) + stats.dist, moving: (s.moving || 0) + stats.moving, max: Math.max(s.max || 0, stats.max), ascent: (s.ascent || 0) + stats.ascent, duration: (s.duration || 0) + stats.duration };
    t.end = Date.now();
  } else {
    const d = new Date(r.start || r.points[0][3] || Date.now());
    const def = `${S.activity === 'hike' ? 'Hike' : 'Trip'} ${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} ${d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`;
    const name = autoName != null ? autoName || def : await prompt('Save trip', 'Trip name', def);
    if (name === null) return;
    const endT = r.points.at(-1)[3] || Date.now();
    t = { id: store.uid(), kind: 'trip', activity: S.activity === 'hike' ? 'hike' : 'drive', name: name || (S.activity === 'hike' ? 'Hike' : 'Trip'), created: r.start || r.points[0][3] || Date.now(), end: autoName != null ? endT : Date.now(), coords: r.points, segStarts: r.segStarts?.length ? r.segStarts : [0], stats, notes: '', color: TRACK_COLORS[state.tracks.length % TRACK_COLORS.length], visible: true };
    state.tracks.push(t);
  }
  await store.put('tracks', t);
  Object.assign(r, { active: false, paused: false, points: [], segStarts: [0], dist: 0, moving: 0, max: 0, ascent: 0, autoHold: autoName == null, continueId: null });
  await store.liveClear();
  refreshOverlays(); updateDash();
  toast(`Trip “${t.name}” saved · ${fmtDist(t.stats.dist, S.units)}`, 4000);
}

async function restoreLive() {
  const rows = await store.liveAll();
  if (!rows.length) return;
  const last = rows.at(-1).stats;
  Object.assign(state.rec, { active: true, paused: false, points: rows.map((x) => x.p), segStarts: [0], ...last });
  const lastT = rows.at(-1).p[3] || 0;
  if (Date.now() - lastT > 30 * 60000) {
    // The car was switched off mid-trip (e.g. yesterday). Save that drive as its own trip instead of
    // joining it to today's with a straight line.
    if (rows.length > 1) {
      const d = new Date(state.rec.start || rows[0].p[3] || lastT);
      await stopRecording(`Trip ${d.toLocaleDateString(undefined, { day: 'numeric', month: 'short' })} ${d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}`);
      toast('Your last drive was saved automatically as a trip', 5000);
    } else { Object.assign(state.rec, { active: false, points: [] }); await store.liveClear(); }
    return;
  }
  toast(`Resumed unsaved trip (${rows.length} points)`);
}

function recMenu() {
  const r = state.rec;
  if (!r.active) {
    const recent = [...state.tracks].filter((t) => (t.kind || 'trip') === 'trip').sort((a, b) => (b.end || b.created) - (a.end || a.created)).slice(0, 3);
    if (!recent.length) return startRecording();
    return openSheet('Start recording', `
      <div class="btns" style="margin-bottom:12px"><button class="primary" data-a="new">● New trip</button></div>
      <p class="note">…or add today’s driving to an existing trip (multi-day expeditions):</p>
      ${recent.map((t) => `<div class="row"><div class="swatch" style="background:${t.color}"></div><div class="grow"><div class="title">${esc(t.name)}</div><div class="sub">${new Date(t.end || t.created).toLocaleString()} · ${fmtDist(t.stats?.dist, S.units)}</div></div><button class="btn" data-a="cont" data-id="${t.id}">Continue</button></div>`).join('')}`, {
      new: () => { closeSheet(); startRecording(); },
      cont: (id) => { closeSheet(); startRecording(false, id); },
    });
  }
  openSheet('Trip recording', `
    <p class="note">${r.points.length} points · ${fmtDist(r.dist, S.units)} · moving ${fmtDuration(r.moving)}</p>
    <div class="btns">
      <button class="primary" data-a="pause">${r.paused ? '▶ Resume' : '❚❚ Pause'}</button>
      <button class="btn" data-a="save">■ Stop &amp; save trip</button>
      <button class="btn danger" data-a="discard">Discard</button>
    </div>`, {
    pause: () => { r.paused = !r.paused; closeSheet(); updateDash(); },
    save: () => { closeSheet(); stopRecording(); },
    discard: async () => {
      if (!(await confirmBox('Discard the current recording? This cannot be undone.'))) return;
      Object.assign(r, { active: false, paused: false, points: [], autoHold: true, continueId: null }); await store.liveClear(); closeSheet(); refreshOverlays(); updateDash();
    },
  });
}

/* =========================================================
   Navigation
   ========================================================= */
function navZoom() { if (state.fix && map.getZoom() < 13) map.easeTo({ center: [state.fix.lon, state.fix.lat], zoom: 15, duration: 500 }); }

function startGoto(target, name) {
  navZoom();
  state.nav = { kind: 'goto', name, target, arrived: false };
  act.log('nav', `go to “${name}”`, { target });
  $('navBar').hidden = false; $('navOffWrap').hidden = true;
  resetNavCard();
  refreshOverlays();
  const byRoad = roadRouting();
  if (state.fix) { if (!byRoad) say(`Going to ${name}. ${spokenDist(distance([state.fix.lon, state.fix.lat], target))}, ${CARD_WORDS[cardinal(bearing([state.fix.lon, state.fix.lat], target))] || ''}. Straight line, not along roads.`); navigate(state.fix); } else toast(byRoad ? 'Navigation set — the road route is worked out when GPS has a fix' : 'Navigation set — waiting for GPS');
  state.follow = true; $('bFollow').classList.add('on');
}
function startRoute(coords, name, reverse, label) {
  let route = coords.map((c) => [c[0], c[1]]);
  if (reverse) route = route.reverse();
  const thin = [route[0]];
  for (const p of route) if (distance(thin.at(-1), p) >= 5) thin.push(p);
  if (thin.at(-1) !== route.at(-1)) thin.push(route.at(-1));
  state.nav = { kind: 'route', name: (label || (reverse ? 'TrackBack: ' : 'Follow: ')) + name, route: thin, cum: cumulative(thin), target: thin.at(-1), hint: null, arrived: false, offAlerted: false };
  act.log('nav', `follow route “${state.nav.name}”`, { points: thin.length, km: +(state.nav.cum.at(-1) / 1000).toFixed(1) });
  $('navBar').hidden = false; $('navOffWrap').hidden = false;
  resetNavCard();
  refreshOverlays();
  navZoom();
  if (state.fix) navigate(state.fix); else map.fitBounds(bbox(thin), { padding: 60, duration: 600 });
  say(`${state.nav.name.replace(':', '.')}. ${spokenDist(state.nav.cum.at(-1))}.`);
  state.follow = true; $('bFollow').classList.add('on');
}
/* ---------- Road directions (optional pack) ---------- */
const roadRouting = () => !!state.router && S.roadRoute !== false;
const ARROWS = { left: '↰', right: '↱', 'sharp left': '↰', 'sharp right': '↱', 'keep left': '↖', 'keep right': '↗', uturn: '⮌', roundabout: '⟳', arrive: '⚑', exit: '↗', merge: '⤴' };
async function planRoad(n, me, reroute = false) {
  if (n.planning) return;
  n.planning = true; n.lastPlan = Date.now();
  const t0 = performance.now();
  try {
    updateActiveRegion(true);
    const res = await state.router.route(me, n.target, { avoidTracks: !!S.avoidTracks });
    if (state.nav !== n) return;
    const straight = distance(me, n.target);
    if (!res || res.offroadStart > 3000) {
      act.log('nav', `road route: none (${res ? Math.round(res.offroadStart) + ' m from the nearest road' : 'no connection'}) — straight line`);
      if (!reroute) { toast('No road route to there — showing the straight line', 5000); say(`Going to ${n.name}. ${spokenDist(straight)}. Straight line, no road route found.`); }
      return;
    }
    const route = [res.coords[0]];
    for (const p of res.coords) if (distance(route.at(-1), p) >= 3) route.push(p);
    if (route.at(-1) !== res.coords.at(-1)) route.push(res.coords.at(-1));
    const cum = cumulative(route);
    let h = null;
    const steps = res.steps.map((s) => { const l = locateOnRoute(s.at, route, cum, h); h = l.segment; return { ...s, along: s.type === 'arrive' ? cum.at(-1) - (res.offroadEnd || 0) : l.along, said: new Set() }; });
    Object.assign(n, { kind: 'road', route, cum, steps, time: res.time, hint: null, offSince: null, offAlerted: false, offroadEnd: res.offroadEnd });
    act.log('nav', `road route ${reroute ? 're' : ''}calculated in ${Math.round(performance.now() - t0)} ms`, { km: +(res.dist / 1000).toFixed(1), min: Math.round(res.time / 60), steps: steps.length, offroadEnd: Math.round(res.offroadEnd), nodes: res.expanded });
    $('navOffWrap').hidden = false; $('navFocus').hidden = false;
    refreshOverlays();
    if (reroute) say('Route recalculated');
    else {
      const first = steps.find((s) => s.type !== 'arrive');
      say(`Going to ${n.name} along roads. ${spokenDist(res.dist)}, about ${Math.max(1, Math.round(res.time / 60))} minutes.${first ? ` In ${spokenDist(Math.max(0, first.along))}, ${first.text}.` : ''}`);
      if (state.fix) navigate(state.fix);
    }
  } catch (e) {
    act.log('error', `road routing failed: ${e?.message || e}`);
  } finally { n.planning = false; }
}
function roadProgress(n, f, me, loc, off) {
  // Next instruction, its distance and spoken prompts.
  const next = n.steps.find((s) => s.along > loc.along - 5);
  n.next = next ? { ...next, left: Math.max(0, next.along - loc.along) } : null;
  if (next) {
    const d = Math.max(0, next.along - loc.along);
    n.stepText = `${ARROWS[next.type] || '↑'} ${fmtDist(d, S.units)} · ${next.text}`;
    const prompts = (f.speed || 0) > 16 ? [1500, 400, 120] : [600, 200, 60];
    const p = prompts.find((x) => d <= x && !next.said.has(x));
    if (p != null) { prompts.filter((x) => x >= p).forEach((x) => next.said.add(x)); if (next.type !== 'arrive' || next.text.startsWith('Leave')) say(p === prompts[2] ? next.text : `In ${spokenDist(d)}, ${next.text}`); }
  }
  // Off the road route: recalculate (not while the GPS is poor or parked).
  const away = off > Math.max(50, Math.min(150, (f.acc || 20) * 2)) && (f.speed || 0) > 2;
  if (!away) { n.offSince = null; return; }
  n.offSince ||= Date.now();
  if (Date.now() - n.offSince > 6000 && Date.now() - (n.lastPlan || 0) > 15000 && distance(me, n.target) > S.arrivalRadius * 2) planRoad(n, me, true);
}
function showRoutingOffer(item) {
  if (!item || $('routeOffer')) return;
  const el = document.createElement('div');
  el.id = 'routeOffer';
  el.innerHTML = `<span>New: <b>road directions</b> — optional ${gb(item.size)} download</span><button class="primary sm">Choose…</button><button class="btn sm">✕</button>`;
  $('app').appendChild(el);
  const [go, x] = el.querySelectorAll('button');
  go.onclick = () => { el.remove(); routingOfferSheet(item); };
  x.onclick = () => el.remove(); // asked again at the next check
  act.log('update', `road directions offered (${gb(item.size)})`);
}
function routingOfferSheet(item) {
  $('routeOffer')?.remove();
  const size = item ? gb(item.size) : 'a large';
  openSheet('Road directions', `
    <p>Rimal can work out routes <b>along roads and streets</b> — like a car sat-nav — and speak each turn: <i>“In 300 metres, turn right onto King Fahd Road.”</i> If your destination is off the road, the route ends at the nearest road and a straight line takes you the rest of the way.</p>
    <p class="warnbox">This is an extra <b>${size}</b> download for the whole of Saudi Arabia, and it takes the same space on this unit. Use Wi-Fi, or copy the file from USB.</p>
    <p class="note">Without it, Go To keeps showing the straight line and direction to the target, as today. You can add or remove road directions any time in <b>Maps → Updates &amp; files</b>.</p>
    <div class="btns"><button class="primary" data-a="yes">⬇ Download road directions</button><button class="btn" data-a="no">Not now</button></div>`, {
    yes: () => { const set = new Set(S.packSkip || []); set.delete('routing'); setS('packSkip', [...set]); setS('routingAsked', true); act.log('update', 'road directions: user chose download'); closeSheet(); checkUpdates(true); },
    no: () => { const set = new Set(S.packSkip || []); set.add('routing'); setS('packSkip', [...set]); setS('routingAsked', true); act.log('update', 'road directions: user chose not now'); closeSheet(); toast('OK — add road directions later in Maps → Updates & files', 5000); },
  });
}
async function removeRouting(ask) {
  const files = Object.values(state.maps).filter((m) => m.kind === 'routing' && packs.keyOfFile(m.name, m.kind) === 'routing');
  if (!files.length) return;
  const total = files.reduce((t, m) => t + (m.size || 0), 0);
  if (ask && !(await confirmBox(`Remove road directions from this unit and free ${gb(total)}? Go To will use the straight line again.`))) return mapsSheet();
  for (const m of files) await store.deleteMapFile(m.name);
  act.log('data', `road directions removed (${gb(total)})`);
  await loadMaps(); mapsSheet();
  toast('Road directions removed', 4000);
}

/* ---------- Hidden goodies ---------- */
let goodiesAt = 0;
function goodies(f) {
  if (Date.now() - goodiesAt < 20000 && !window.__rimalTestGoodiesNow) return;
  goodiesAt = Date.now();
  emergencyNumbers(); // keeps the country (currency, emergency numbers) up to date
  const m = milestone(S.odometer, S.milestones);
  if (m) { setS('milestones', [...new Set([...(S.milestones || []), ...passedMilestones(S.odometer)])]); shootingStar(`${m.toLocaleString()} km with Rimal. Keep making your mark.`); act.log('app', `milestone ${m} km`); return; }
  const l = landmarkNear(f.lon, f.lat, S.landmarksSeen);
  if (l) { setS('landmarksSeen', [...(S.landmarksSeen || []), l.name]); toast(`📍 ${l.name}: ${l.fact}`, 12000); return; }
  // Camping under the stars: parked for 10 minutes after dark, once a night.
  const night = new Date().getHours() >= 20 || new Date().getHours() < 4;
  if (night && (f.speed || 0) < 0.5) {
    state.parkedSince = state.parkedSince || Date.now();
    const today = new Date().toDateString();
    if (Date.now() - state.parkedSince > 600000 && S.starNight !== today) { setS('starNight', today); shootingStar('Make a wish.'); }
  } else state.parkedSince = null;
}
let aboutTaps = 0;
function setTrackFocus(on) {
  setS('trackFocus', on);
  for (const id of ['navroute-case', 'navroute-arrows']) if (map.getLayer(id)) map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
  $('navFocus').classList.toggle('on', on);
  state.focusZoomed = false;
  if (on) { state.follow = true; toast(`Track focus on: close-up view (zoom ${S.focusZoom || 18}), track arrows, and which way to steer`, 5000); }
  act.log('nav', `track focus ${on ? 'on' : 'off'}`);
}
function resetNavCard() {
  document.querySelector('#navOffWrap label').textContent = 'Off track'; $('navOff').textContent = '—';
  $('navFocus').hidden = state.nav?.kind === 'goto'; // track focus is for routes and trips
}
function stopNav() {
  if (state.nav) act.log('nav', 'navigation stopped');
  if (state.nav && S.trackFocus && state.nav.kind !== 'goto') map.easeTo({ zoom: Math.min(map.getZoom(), 15), duration: 600 });
  state.nav = null; resetNavCard(); $('navBar').hidden = true; hideAlert(); refreshOverlays(); }

function navigate(f) {
  const n = state.nav;
  if (!n) return;
  const me = [f.lon, f.lat];
  let dist, aim, off = null;
  if (n.kind === 'goto' && !n.roadTried && roadRouting()) { n.roadTried = true; planRoad(n, me); }
  if (n.kind === 'goto') { dist = distance(me, n.target); aim = n.target; }
  else {
    const loc = locateOnRoute(me, n.route, n.cum, n.hint);
    n.hint = loc.segment; off = loc.offRoute;
    dist = loc.remaining + (off > 30 ? off : 0);
    const look = Math.max(60, (f.speed || 0) * 8);
    aim = off > 150 ? loc.point : pointAlong(n.route, n.cum, loc.along + look);
    const a = n.route[loc.segment], b = n.route[Math.min(loc.segment + 1, n.route.length - 1)];
    let side = (b[0] - a[0]) * (me[1] - a[1]) - (b[1] - a[1]) * (me[0] - a[0]); // > 0: you are left of the track
    // Driving the track the opposite way: left and right swap.
    if (f.heading != null && a !== b && Math.abs(((f.heading - bearing(a, b) + 540) % 360) - 180) > 90) side = -side;
    const lab = document.querySelector('#navOffWrap label');
    if (off < Math.max(10, f.acc || 0) || a === b) { lab.textContent = 'Track'; $('navOff').textContent = 'on track'; }
    else { lab.textContent = side > 0 ? 'Steer right' : 'Steer left'; $('navOff').textContent = side > 0 ? `${fmtDist(off, S.units)} ▶` : `◀ ${fmtDist(off, S.units)}`; }
    $('navOff').style.color = off > S.offRouteAlert ? 'var(--danger)' : '';
    if (n.kind === 'road') roadProgress(n, f, me, loc, off);
    else if (off > S.offRouteAlert && !n.offAlerted) { n.offAlerted = true; alertBar(`OFF TRACK · ${fmtDist(off, S.units)}`); beep(2); }
    else if (off < S.offRouteAlert * 0.6 && n.offAlerted) { n.offAlerted = false; hideAlert(); }
  }
  n.aim = aim; n.dist = dist;
  const brg = bearing(me, aim);
  const rel = f.heading != null ? brg - f.heading : brg - map.getBearing();
  $('navArrowSvg').style.transform = `rotate(${rel}deg)`;
  $('navName').textContent = n.kind === 'road' && n.stepText ? n.stepText : n.name;
  $('navDist').textContent = fmtDist(dist, S.units);
  $('navBrg').textContent = `${Math.round(brg)}° ${cardinal(brg)}`;
  const spd = f.speed > 1.5 ? f.speed : null;
  $('navEta').textContent = spd ? fmtDuration(dist / spd) : n.kind === 'road' && n.time ? fmtDuration(n.time * dist / Math.max(1, n.cum.at(-1))) : '—';
  if (!n.arrived && distance(me, n.target) < S.arrivalRadius && (n.kind === 'goto' || n.cum.at(-1) - (n.cum[n.hint] || 0) < S.arrivalRadius * 3)) {
    n.arrived = true; alertBar(`ARRIVED · ${n.name}`, true); beep(3); setTimeout(hideAlert, 8000);
  }
  voiceNav(n, dist, brg);
  updateNavLine();
}

function alertBar(text, ok = false) { act.log('nav', `alert: ${text}`); say(text.replace(/^[^A-Za-z]+/, '')); const a = $('alertBar'); a.textContent = text; a.className = ok ? 'ok' : ''; a.hidden = false; }
function hideAlert() { $('alertBar').hidden = true; }

let audioCtx, chromeT;
function beep(n = 1, freq = 880) {
  try {
    audioCtx ||= new (window.AudioContext || window.webkitAudioContext)();
    for (let i = 0; i < n; i++) {
      const o = audioCtx.createOscillator(), g = audioCtx.createGain();
      o.frequency.value = freq; o.connect(g); g.connect(audioCtx.destination);
      const t = audioCtx.currentTime + i * 0.3;
      g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.5, t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
      o.start(t); o.stop(t + 0.25);
    }
  } catch { /* ignore */ }
}

/* =========================================================
   Route planner / measure
   ========================================================= */
function startPlan(mode) {
  closeSheet(); unfollow();
  state.plan = { mode, points: [] };
  $('planBar').hidden = false;
  renderPlanBar(); refreshPlan();
  toast(mode === 'measure' ? 'Tap the map to measure' : 'Tap the map to add route points');
}
function refreshPlan() {
  const p = state.plan;
  src('plan')?.setData(fc(p ? [...(p.points.length > 1 ? [line(p.points)] : []), ...p.points.map((c) => ({ type: 'Feature', properties: {}, geometry: { type: 'Point', coordinates: c } }))] : []));
}
function renderPlanBar() {
  const p = state.plan; if (!p) return;
  const total = pathLength(p.points);
  const lastLeg = p.points.length > 1 ? `${fmtDist(distance(p.points.at(-2), p.points.at(-1)), S.units)} @ ${Math.round(bearing(p.points.at(-2), p.points.at(-1)))}°` : '—';
  $('planInfo').innerHTML = `<b>${p.mode === 'measure' ? 'Measure' : 'Plan route'}</b> · ${p.points.length} pts · total <b>${fmtDist(total, S.units)}</b> · last leg ${lastLeg}`;
  $('planSave').hidden = p.mode === 'measure';
  $('planGo').hidden = p.points.length < 2;
}
function stopPlan() { state.plan = null; $('planBar').hidden = true; refreshPlan(); }
async function savePlan() {
  const p = state.plan; if (!p || p.points.length < 2) return toast('Add at least two points');
  const name = await prompt('Save route', 'Route name', `Route ${state.tracks.filter((t) => t.kind === 'route').length + 1}`);
  if (name === null) return;
  const t = { id: store.uid(), kind: 'route', name: name || 'Route', created: Date.now(), coords: p.points.map((c) => [c[0], c[1], null, null]), stats: { dist: pathLength(p.points) }, color: '#00e5ff', visible: true };
  await store.put('tracks', t); state.tracks.push(t); stopPlan(); refreshOverlays();
  toast(`Route “${t.name}” saved — find it in Trips → Routes`);
}

/* =========================================================
   Waypoints
   ========================================================= */
async function addWaypoint(lon, lat, ele, defaultName) {
  const name = await prompt('New waypoint', 'Name', defaultName || `WP ${state.waypoints.length + 1}`);
  if (name === null) return null;
  const w = { id: store.uid(), name: name || 'Waypoint', lon, lat, ele: ele ?? null, created: Date.now(), color: '#e8a33d', alertRadius: 0 };
  await store.put('waypoints', w); state.waypoints.push(w); refreshOverlays();
  toast(`Waypoint “${w.name}” saved`);
  return w;
}
function markHere() {
  const f = state.fix;
  if (!f) { const c = map.getCenter(); return addWaypoint(c.lng, c.lat, null, 'Map point'); }
  addWaypoint(f.lon, f.lat, f.alt ?? state.ground);
}

let popup;
async function showPointPopup(lngLat, title, wp) {
  popup?.remove();
  const div = document.createElement('div');
  div.className = 'pop';
  const p = [lngLat.lng, lngLat.lat];
  const me = state.fix ? [state.fix.lon, state.fix.lat] : null;
  const dist = me ? `${fmtDist(distance(me, p), S.units)} · ${Math.round(bearing(me, p))}° from you` : '';
  div.innerHTML = `<div class="title"></div><div class="sub">${fmtCoord(p[0], p[1], S.coordFormat)}<br>${dist}<br><span class="ele">elevation …</span></div>
    <div class="btns"><button class="primary" data-a="go">➤ Go here</button>${wp ? '<button class="btn" data-a="edit">Edit</button>' : '<button class="btn" data-a="save">⚑ Save</button>'}</div>`;
  div.querySelector('.title').textContent = title;
  div.querySelector('[data-a=go]').onclick = () => { popup.remove(); startGoto(p, wp ? wp.name : 'Map point'); };
  const s = div.querySelector('[data-a=save]'); if (s) s.onclick = async () => { popup.remove(); await addWaypoint(p[0], p[1], await tiles.elevationAt(p[0], p[1]).catch(() => null)); };
  const e = div.querySelector('[data-a=edit]'); if (e) e.onclick = () => { popup.remove(); editWaypoint(wp); };
  popup = new maplibregl.Popup({ closeOnClick: true, maxWidth: '330px' }).setLngLat(lngLat).setDOMContent(div).addTo(map);
  const ele = await tiles.elevationAt(p[0], p[1]).catch(() => null);
  div.querySelector('.ele').textContent = ele != null ? `elevation ${fmtAlt(ele, S.units)}` : '';
}

function editWaypoint(w) {
  openSheet('Edit waypoint', `
    <div class="field"><label>Name</label><input type="text" id="wName"></div>
    <div class="field"><label>Notes</label><textarea id="wNotes"></textarea></div>
    <div class="field"><label>Colour</label><div class="seg" id="wColor">${['#e8a33d', '#e5484d', '#2f9bff', '#46a758', '#c04cff', '#ffffff'].map((c) => `<button data-c="${c}" style="color:${c}">●</button>`).join('')}</div></div>
    <div class="field"><label>Proximity alert (hazard, soft sand, camp…)</label><div class="seg" id="wAlert">${[[0, 'Off'], [100, '100 m'], [250, '250 m'], [500, '500 m'], [1000, '1 km']].map(([v, l]) => `<button data-v="${v}">${l}</button>`).join('')}</div></div>
    <p class="note">${fmtCoord(w.lon, w.lat, S.coordFormat)}${w.ele != null ? ' · ' + fmtAlt(w.ele, S.units) : ''}</p>
    <div class="btns"><button class="primary" data-a="save">Save</button><button class="btn" data-a="go">➤ Go To</button><button class="btn danger" data-a="del">Delete</button></div>`, {
    save: async () => { w.name = $('wName').value || w.name; w.notes = $('wNotes').value; await store.put('waypoints', w); refreshOverlays(); closeSheet(); },
    go: () => { closeSheet(); startGoto([w.lon, w.lat], w.name); },
    del: async () => {
      if (!(await confirmBox(`Delete waypoint “${esc(w.name)}”?`))) return;
      await store.del('waypoints', w.id); state.waypoints = state.waypoints.filter((x) => x !== w); refreshOverlays(); closeSheet();
    },
  });
  $('wName').value = w.name; $('wNotes').value = w.notes || '';
  const seg = $('wColor'), al = $('wAlert');
  const mark = () => { seg.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.c === (w.color || '#e8a33d'))); al.querySelectorAll('button').forEach((b) => b.classList.toggle('on', +b.dataset.v === (w.alertRadius || 0))); };
  seg.onclick = (e) => { const c = e.target.closest('button')?.dataset.c; if (c) { w.color = c; mark(); } };
  al.onclick = (e) => { const v = e.target.closest('button')?.dataset.v; if (v != null) { w.alertRadius = +v; if (+v && w.color === '#e8a33d') w.color = '#e5484d'; mark(); } };
  mark();
}

/* =========================================================
   Sheets
   ========================================================= */
let sheetHandlers = {};
// Screens opened from another screen are remembered, so the phone's Back button returns to the previous
// one. The previous screen's own elements are kept (not re-drawn), so what was typed or chosen stays.
const sheetStack = [];
function openSheet(title, html, handlers = {}) {
  const cur = $('sheetTitle').textContent, open = !$('sheet').hidden;
  if (cur !== title || !open) act.log('screen', `open “${title}”`);
  const back = sheetStack.findIndex((e) => e.title === title);
  if (back >= 0) sheetStack.length = back;               // reopening an earlier screen: drop what came after it
  else if (open && cur && cur !== title && !resolveDialog) {
    const frag = document.createDocumentFragment();
    while ($('sheetBody').firstChild) frag.appendChild($('sheetBody').firstChild);
    sheetStack.push({ title: cur, frag, handlers: sheetHandlers });
  }
  $('sheetTitle').textContent = title; $('sheetBody').innerHTML = html; sheetHandlers = handlers; $('sheet').hidden = false;
}
function closeSheet() { sheetStack.length = 0; $('sheet').hidden = true; $('sheetBody').innerHTML = ''; sheetHandlers = {}; resolveDialog?.(null); }
/** Back one screen; returns false when no screen is open. */
function sheetBack() {
  if ($('sheet').hidden) return false;
  if (resolveDialog) { closeSheet(); return true; }      // a question box: Back = cancel
  const prev = sheetStack.pop();
  if (!prev) { closeSheet(); return true; }
  act.log('screen', `back to “${prev.title}”`);
  $('sheetTitle').textContent = prev.title; $('sheetBody').replaceChildren(prev.frag); sheetHandlers = prev.handlers;
  return true;
}
/* The phone's Back button: previous screen → close → leave the planning bar → (twice) send Rimal to the
   background. Rimal keeps running there, so a trip being recorded or a route being followed continues. */
let backArmedAt = 0;
async function onBackButton() {
  if (sheetBack()) return;
  if (!$('planBar').hidden) return $('planClose').click();
  if (Date.now() - backArmedAt < 2500) { backArmedAt = 0; act.log('app', 'back: to background'); try { (await import('@capacitor/app')).App.minimizeApp(); } catch { /* not on Android */ } return; }
  backArmedAt = Date.now();
  toast(state.rec?.active || state.nav ? 'Press Back again to leave Rimal — recording and navigation keep running' : 'Press Back again to leave Rimal');
}
if (native.isNative) import('@capacitor/app').then(({ App }) => App.addListener('backButton', onBackButton)).catch((e) => console.warn('Back button', e));
$('sheetClose').onclick = closeSheet;
$('sheet').addEventListener('click', (e) => {
  if (e.target === $('sheet')) return closeSheet();
  const b = e.target.closest('[data-a]');
  if (b && sheetHandlers[b.dataset.a]) sheetHandlers[b.dataset.a](b.dataset.id, b);
});
let resolveDialog;
function prompt(title, label, value = '') {
  return new Promise((resolve) => {
    openSheet(title, `<div class="field"><label>${label}</label><input type="text" id="pIn"></div><div class="btns"><button class="primary" data-a="ok">Save</button><button class="btn" data-a="cancel">Cancel</button></div>`, {
      ok: () => { const v = $('pIn').value.trim(); resolveDialog = null; closeSheet(); resolve(v); },
      cancel: () => closeSheet(),
    });
    resolveDialog = (v) => { resolveDialog = null; resolve(v); };
    const i = $('pIn'); i.value = value; i.focus(); i.select();
    i.onkeydown = (e) => { if (e.key === 'Enter') sheetHandlers.ok(); };
  });
}
function confirmBox(text) {
  return new Promise((resolve) => {
    const prev = { title: $('sheetTitle').textContent, html: $('sheetBody').innerHTML, h: sheetHandlers, open: !$('sheet').hidden };
    openSheet('Confirm', `<p>${text}</p><div class="btns"><button class="primary" data-a="yes">Yes</button><button class="btn" data-a="no">No</button></div>`, {
      yes: () => { prev.open ? openSheet(prev.title, prev.html, prev.h) : closeSheet(); resolve(true); },
      no: () => { prev.open ? openSheet(prev.title, prev.html, prev.h) : closeSheet(); resolve(false); },
    });
  });
}
let toastT;
function toast(msg, ms = 3000) { act.log('app', `toast: ${msg}`); const t = $('toast'); t.textContent = msg; t.hidden = false; clearTimeout(toastT); toastT = setTimeout(() => (t.hidden = true), ms); }
const segHtml = (key, opts) => `<div class="seg">${opts.map(([v, l]) => `<button data-a="set" data-id="${key}:${v}" class="${String(S[key]) === String(v) ? 'on' : ''}">${l}</button>`).join('')}</div>`;

/* ---------- Go To ---------- */
function gotoSheet() {
  const me = state.fix ? [state.fix.lon, state.fix.lat] : null;
  const wps = [...state.waypoints].sort((a, b) => (me ? distance(me, [a.lon, a.lat]) - distance(me, [b.lon, b.lat]) : b.created - a.created));
  openSheet('Go To', `
    <div class="field"><label>Coordinates</label><input type="text" id="gCoord" placeholder="24.7136, 46.6753 · N24 42.816 E46 40.518 · Google Maps link"></div>
    ${state.router ? `<div class="field"><label>Route</label>${segHtml('roadRoute', [['true', '🛣 Along roads'], ['false', '➝ Straight line']])}</div>${S.roadRoute !== false ? `<label class="toggle"><span>Avoid desert tracks</span><input type="checkbox" id="gAvoid" ${S.avoidTracks ? 'checked' : ''}></label>` : ''}` : `<p class="note">Go To shows the straight line. For directions along roads, add <b>Road directions</b> in Maps → Updates &amp; files.</p>`}
    <div class="btns" style="margin-bottom:16px"><button class="primary" data-a="go">➤ Navigate</button><button class="btn" data-a="save">⚑ Save as waypoint</button><button class="btn" data-a="show">Show on map</button></div>
    <div class="field"><label>Project a point — bearing and distance from ${me ? 'your position' : 'the map centre'}</label>
      <div class="btns"><input type="number" id="pBrg" placeholder="Bearing °" style="flex:1"><input type="number" id="pDist" placeholder="Distance ${S.units === 'imperial' ? 'mi' : 'km'}" style="flex:1"><button class="btn" data-a="proj">➤ Go</button></div></div>
    <div class="field"><label>Or pick a waypoint</label></div>
    ${wps.length ? wps.map((w) => `<div class="row"><div class="swatch" style="background:${w.color || '#e8a33d'}"></div><div class="grow"><div class="title">${esc(w.name)}</div><div class="sub">${me ? fmtDist(distance(me, [w.lon, w.lat]), S.units) + ' · ' + Math.round(bearing(me, [w.lon, w.lat])) + '° · ' : ''}${fmtCoord(w.lon, w.lat, S.coordFormat)}</div></div><button class="primary" data-a="wp" data-id="${w.id}">➤</button></div>`).join('') : '<div class="empty">No waypoints yet — tap Mark while driving or long-press the map.</div>'}`, {
    go: () => { const c = parseCoord($('gCoord').value); if (!c) return toast('Could not read those coordinates'); closeSheet(); startGoto(c, fmtCoord(c[0], c[1], S.coordFormat)); },
    save: async () => { const c = parseCoord($('gCoord').value); if (!c) return toast('Could not read those coordinates'); closeSheet(); await addWaypoint(c[0], c[1], null); },
    show: () => { const c = parseCoord($('gCoord').value); if (!c) return toast('Could not read those coordinates'); closeSheet(); unfollow(); map.flyTo({ center: c, zoom: Math.max(map.getZoom(), 13) }); showPointPopup({ lng: c[0], lat: c[1] }, 'Entered point'); },
    proj: () => {
      const b = +$('pBrg').value, dk = +$('pDist').value;
      if (!isFinite(b) || !(dk > 0)) return toast('Enter a bearing and a distance');
      const from = me || [map.getCenter().lng, map.getCenter().lat];
      const c = destination(from, b, dk * (S.units === 'imperial' ? 1609.344 : 1000));
      closeSheet(); startGoto(c, `${Math.round(b)}° / ${dk} ${S.units === 'imperial' ? 'mi' : 'km'}`);
    },
    wp: (id) => { const w = state.waypoints.find((x) => x.id === id); closeSheet(); startGoto([w.lon, w.lat], w.name); },
    set: (id) => { const [k, v] = id.split(':'); const keep = $('gCoord')?.value; setS(k, v === 'true'); gotoSheet(); if (keep) $('gCoord').value = keep; },
  });
  const av = $('gAvoid'); if (av) av.onchange = (e) => setS('avoidTracks', e.target.checked);
}

/* ---------- Search & POIs ---------- */
function searchSheet(q = '') {
  const me = state.fix ? [state.fix.lon, state.fix.lat] : [map.getCenter().lng, map.getCenter().lat];
  let results = [];
  const coord = parseCoord(q);
  if (q) {
    results = poiSearch(q, me);
    // Also search what the offline street map has loaded around the view.
    if (src('protomaps')) {
      const seen = new Set(results.map((r) => r[1][3]));
      for (const sl of ['places', 'pois']) {
        for (const f of map.querySourceFeatures('protomaps', { sourceLayer: sl })) {
          const n = f.properties['name:en'] || f.properties.name, na = f.properties['name:ar'] || f.properties.name;
          if (!n || seen.has(n) || !(`${n} ${na}`.toLowerCase().includes(q.toLowerCase()))) continue;
          seen.add(n);
          const c = f.geometry.type === 'Point' ? f.geometry.coordinates : null; if (!c) continue;
          results.push([distance(me, c), [c[0], c[1], sl === 'places' ? 'place' : 'sight', n, na]]);
        }
      }
      results.sort((a, b) => a[0] - b[0]);
    }
  }
  const row = (d, p, i) => `<div class="row"><div class="grow"><div class="title">${POI_CATS[p[2]]?.icon || '•'} ${esc(p[3] || p[4] || POI_CATS[p[2]]?.label)}</div><div class="sub">${POI_CATS[p[2]]?.label || ''} · ${fmtDist(d, S.units)} · ${Math.round(bearing(me, p))}° ${p[4] && p[3] && p[4] !== p[3] ? '· ' + esc(p[4]) : ''}</div></div><button class="btn sm" data-a="show" data-id="${i}">Show</button><button class="primary" data-a="go" data-id="${i}">➤</button></div>`;
  openSheet('Search', `
    <div class="btns" style="margin-bottom:10px"><input type="text" id="sQ" placeholder="Town, place, fuel station… or coordinates" style="flex:1"><button class="primary" data-a="find">Search</button></div>
    ${coord ? `<div class="row"><div class="grow"><div class="title">📍 ${fmtCoord(coord[0], coord[1], S.coordFormat)}</div></div><button class="primary" data-a="gocoord">➤ Go</button></div>` : ''}
    ${q ? (results.length ? results.map(([d, p], i) => row(d, p, i)).join('') : '<div class="empty">Nothing found offline.</div>') : `
      <div class="field"><label>Nearest ${state.fix ? 'to you' : 'to map centre'}</label></div>
      <div class="chips">${Object.entries(POI_CATS).map(([k, c]) => `<button class="btn" data-a="cat" data-id="${k}">${c.icon} ${c.label}</button>`).join('')}</div>
      <p class="note">${poiCount() ? `${poiCount().toLocaleString()} places & POIs available offline${state.poiVersion ? ' (pack ' + fmtVer(state.poiVersion) + ')' : ''}.` : 'Install the <b>Places & POIs</b> pack from Maps → Updates for full offline search. Until then, search covers names visible on the loaded map.'}</p>
      <label class="toggle"><span>Show POIs on the map</span><input type="checkbox" id="sPois" ${S.showPois ? 'checked' : ''}></label>`}`, {
    find: () => searchSheet($('sQ').value),
    gocoord: () => { closeSheet(); startGoto(coord, fmtCoord(coord[0], coord[1], S.coordFormat)); },
    cat: (k) => {
      const list = nearest(me, k, 30);
      openSheet(`Nearest: ${POI_CATS[k].label}`, list.length ? list.map(([d, p], i) => row(d, p, i)).join('') : '<div class="empty">None in the offline POI pack.</div>', {
        go: (i) => { const p = list[+i][1]; closeSheet(); startGoto([p[0], p[1]], p[3] || POI_CATS[k].label); },
        show: (i) => { const p = list[+i][1]; closeSheet(); unfollow(); map.flyTo({ center: [p[0], p[1]], zoom: 15 }); showPointPopup({ lng: p[0], lat: p[1] }, p[3] || POI_CATS[k].label); },
      });
    },
    go: (i) => { const p = results[+i][1]; closeSheet(); startGoto([p[0], p[1]], p[3] || p[4]); },
    show: (i) => { const p = results[+i][1]; closeSheet(); unfollow(); map.flyTo({ center: [p[0], p[1]], zoom: 14 }); showPointPopup({ lng: p[0], lat: p[1] }, p[3] || p[4] || ''); },
  });
  const i = $('sQ'); i.value = q; i.onkeydown = (e) => { if (e.key === 'Enter') searchSheet(i.value); };
  const t = $('sPois'); if (t) t.onchange = (e) => { setS('showPois', e.target.checked); refreshOverlays(); };
}

/* ---------- TrackBack ---------- */
function trackBackSheet() {
  const me = state.fix ? [state.fix.lon, state.fix.lat] : null;
  const list = [...state.tracks].sort((a, b) => b.created - a.created);
  const cur = state.rec.points.length > 5;
  openSheet('TrackBack & follow', `
    <p class="note">Retrace a trip back to where it started, or follow a trip / planned route forwards.</p>
    ${cur ? `<div class="row"><div class="swatch" style="background:#e5000b"></div><div class="grow"><div class="title">Current recording</div><div class="sub">${fmtDist(state.rec.dist, S.units)} · back to start point</div></div><button class="primary" data-a="cur">↶ Back to start</button></div>` : ''}
    ${list.map((t) => `<div class="row"><div class="swatch" style="background:${t.color}"></div><div class="grow"><div class="title">${t.kind === 'route' ? '⇢ ' : ''}${esc(t.name)}</div><div class="sub">${new Date(t.created).toLocaleDateString()} · ${fmtDist(t.stats?.dist ?? pathLength(t.coords), S.units)}${me ? ' · start ' + fmtDist(distance(me, t.coords[0]), S.units) + ' away' : ''}</div></div><button class="primary" data-a="back" data-id="${t.id}">↶ Back</button><button class="btn" data-a="fwd" data-id="${t.id}">Follow</button></div>`).join('')}
    ${!cur && !list.length ? '<div class="empty">No trips yet. Tap ● Record on the map to record one, or switch on auto-record in Settings.</div>' : ''}`, {
    cur: () => { closeSheet(); startRoute(state.rec.points, 'current trip', true); },
    back: (id) => { const t = state.tracks.find((x) => x.id === id); closeSheet(); startRoute(t.coords, t.name, true); },
    fwd: (id) => { const t = state.tracks.find((x) => x.id === id); closeSheet(); startRoute(t.coords, t.name, false); },
  });
}

/* ---------- Trips library ---------- */
let libTab = 'trips';
function tripsSheet() {
  const me = state.fix ? [state.fix.lon, state.fix.lat] : null;
  const byKind = (k) => [...state.tracks].filter((t) => (k === 'trips' ? !t.kind || t.kind === 'trip' : k === 'routes' ? t.kind === 'route' : t.kind === 'import')).sort((a, b) => b.created - a.created);
  const wps = [...state.waypoints].sort((a, b) => b.created - a.created);
  const trackRow = (t) => `<div class="row"><div class="swatch" style="background:${t.color};opacity:${t.visible === false ? 0.25 : 1}"></div><div class="grow"><div class="title">${esc(t.name)}</div><div class="sub">${new Date(t.created).toLocaleDateString()} · ${fmtDist(t.stats?.dist ?? pathLength(t.coords), S.units)}${t.stats?.moving ? ' · ' + fmtDuration(t.stats.moving) : ''}${t.segStarts?.length > 1 ? ' · ' + t.segStarts.length + ' days/legs' : ''}</div></div><button class="primary sm" data-a="open" data-id="${t.id}">Open</button></div>`;
  const counts = { trips: byKind('trips').length, routes: byKind('routes').length, imports: byKind('imports').length, wpts: wps.length };
  const body = libTab === 'wpts'
    ? (wps.length ? wps.map((w) => `<div class="row"><div class="swatch" style="background:${w.color || '#e8a33d'}"></div><div class="grow"><div class="title">${esc(w.name)}${w.alertRadius ? ' ⚠' : ''}</div><div class="sub">${me ? fmtDist(distance(me, [w.lon, w.lat]), S.units) + ' · ' : ''}${fmtCoord(w.lon, w.lat, S.coordFormat)}</div></div><button class="btn sm" data-a="wshow" data-id="${w.id}">Show</button><button class="btn sm" data-a="wgo" data-id="${w.id}">➤</button><button class="btn sm" data-a="wedit" data-id="${w.id}">Edit</button></div>`).join('') : '<div class="empty">No waypoints</div>')
    : (byKind(libTab).map(trackRow).join('') || `<div class="empty">${libTab === 'trips' ? 'No trips yet. Tap ● Record on the map to record one, or switch on auto-record in Settings.' : libTab === 'routes' ? 'No routes — use Tools → Route planner.' : 'No imported tracks — import GPX/KML below.'}</div>`);
  openSheet('Trips', `
    <div class="tabs">${[['trips', 'Trips'], ['routes', 'Routes'], ['imports', 'Imported'], ['wpts', 'Waypoints']].map(([k, l]) => `<button data-a="tab" data-id="${k}" class="${libTab === k ? 'on' : ''}">${l} (${counts[k]})</button>`).join('')}</div>
    <div class="btns" style="margin-bottom:8px"><button class="primary" data-a="import">Import GPX / KML / GeoJSON</button><button class="btn" data-a="expall">Export all (GPX)</button></div>
    ${body}`, {
    tab: (id) => { libTab = id; tripsSheet(); },
    import: () => pickFile('.gpx,.kml,.kmz,.zip,.geojson,.json,application/gpx+xml,application/xml,text/xml,application/zip', importFiles, true),
    expall: () => exportGPX({ tracks: state.tracks, waypoints: state.waypoints }, `rimal-all-${dateStamp()}.gpx`),
    open: (id) => tripDetail(state.tracks.find((x) => x.id === id)),
    wshow: (id) => { const w = state.waypoints.find((x) => x.id === id); closeSheet(); unfollow(); map.flyTo({ center: [w.lon, w.lat], zoom: Math.max(14, map.getZoom()) }); showPointPopup({ lng: w.lon, lat: w.lat }, w.name, w); },
    wgo: (id) => { const w = state.waypoints.find((x) => x.id === id); closeSheet(); startGoto([w.lon, w.lat], w.name); },
    wedit: (id) => editWaypoint(state.waypoints.find((x) => x.id === id)),
  });
}

function tripWaypoints(t) {
  const end = t.end || (t.coords.at(-1)?.[3]) || t.created;
  return state.waypoints.filter((w) => w.created >= t.created - 600000 && w.created <= end + 600000);
}
function tripDetail(t) {
  const s = t.stats || {};
  const wps = tripWaypoints(t);
  const avg = s.moving ? s.dist / s.moving : null;
  openSheet(t.kind === 'route' ? 'Route' : 'Trip', `
    <div class="field"><label>Name</label><input type="text" id="tName"></div>
    <div class="field"><label>Colour on the map</label><div class="seg tcolors" id="tColor">${TRACK_PICK.map((c) => `<button data-c="${c}" aria-label="colour ${c}" style="color:${c}">●</button>`).join('')}<input type="color" id="tColorAny" title="Any colour" value="${/^#[0-9a-f]{6}$/i.test(t.color || '') ? t.color : '#ff5a1f'}"></div></div>
    <div class="grid stats">
      <div class="cell"><label>Distance</label><b>${fmtDist(s.dist ?? pathLength(t.coords), S.units)}</b></div>
      <div class="cell"><label>Moving time</label><b>${fmtDuration(s.moving)}</b></div>
      <div class="cell"><label>Total time</label><b>${fmtDuration(s.duration)}</b></div>
      <div class="cell"><label>Avg moving</label><b>${fmtSpeed(avg, S.units)} ${speedUnit(S.units)}</b></div>
      <div class="cell"><label>Max speed</label><b>${fmtSpeed(s.max, S.units)} ${speedUnit(S.units)}</b></div>
      <div class="cell"><label>Climb</label><b>${fmtAlt(s.ascent, S.units)}</b></div>
    </div>
    <p class="note">${new Date(t.created).toLocaleString()}${t.end ? ' → ' + new Date(t.end).toLocaleString() : ''}${t.segStarts?.length > 1 ? ` · ${t.segStarts.length} legs` : ''}</p>
    ${t.kind === 'route' ? '' : profileSVG(t.coords, S.units)}
    <div class="field"><label>Notes</label><textarea id="tNotes" placeholder="Who came, conditions, fuel used, where you camped…"></textarea></div>
    ${wps.length ? `<div class="field"><label>Waypoints on this trip</label></div>${wps.map((w) => `<div class="row"><div class="swatch" style="background:${w.color || '#e8a33d'}"></div><div class="grow"><div class="title">${esc(w.name)}</div><div class="sub">${new Date(w.created).toLocaleTimeString()}</div></div></div>`).join('')}` : ''}
    <div class="btns" style="margin-top:12px">
      <button class="primary" data-a="save">Save</button>
      <button class="btn" data-a="show">Show on map</button>
      <button class="btn" data-a="back">↶ TrackBack</button>
      <button class="btn" data-a="fwd">Follow</button>
      ${t.kind === 'route' ? '' : '<button class="btn" data-a="cont">Continue this trip next time</button>'}
      <button class="btn" data-a="vis">${t.visible === false ? 'Show' : 'Hide'} on map</button>
      <button class="btn" data-a="exp">Export GPX</button>
      <button class="btn danger" data-a="del">Delete</button>
    </div>`, {
    save: async () => { t.name = $('tName').value || t.name; t.notes = $('tNotes').value; await store.put('tracks', t); toast('Saved'); tripsSheet(); },
    show: () => { closeSheet(); unfollow(); map.fitBounds(bbox(t.coords), { padding: 60 }); },
    back: () => { closeSheet(); startRoute(t.coords, t.name, true); },
    fwd: () => { closeSheet(); startRoute(t.coords, t.name, false); },
    cont: () => { setS('continueTripId', t.id); toast(`Your next drive will be added to “${t.name}”`); },
    vis: async () => { t.visible = t.visible === false; await store.put('tracks', t); refreshOverlays(); tripDetail(t); },
    exp: () => exportGPX({ tracks: [t], waypoints: tripWaypoints(t) }, `${t.name.replace(/[^\w\- ]+/g, '_')}.gpx`),
    del: async () => {
      if (!(await confirmBox(`Delete “${esc(t.name)}”? This cannot be undone.`))) return;
      await store.del('tracks', t.id); state.tracks = state.tracks.filter((x) => x.id !== t.id);
      if (S.continueTripId === t.id) setS('continueTripId', null);
      refreshOverlays(); tripsSheet();
    },
  });
  $('tName').value = t.name; $('tNotes').value = t.notes || '';
  // Colour changes apply and save straight away.
  const seg = $('tColor');
  const mark = () => seg.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.c.toLowerCase() === String(t.color || '').toLowerCase()));
  const setColor = async (c) => { t.color = c; mark(); const x = state.tracks.find((y) => y.id === t.id); if (x && x !== t) x.color = c; await store.put('tracks', t); refreshOverlays(); };
  seg.onclick = (e) => { const c = e.target.closest('button')?.dataset.c; if (c) setColor(c); };
  $('tColorAny').oninput = (e) => setColor(e.target.value);
  mark();
}

/* ---------- import / export ---------- */
function parseKML(text, fileName) {
  const doc = new DOMParser().parseFromString(text, 'application/xml');
  const coords = (s) => s.trim().split(/\s+/).map((c) => c.split(',').map(Number)).filter((c) => c.length >= 2 && isFinite(c[0])).map((c) => [c[0], c[1], c[2] ?? null, null]);
  const tracks = [], waypoints = [];
  for (const pm of doc.getElementsByTagName('Placemark')) {
    const name = pm.getElementsByTagName('name')[0]?.textContent?.trim() || fileName;
    for (const ls of pm.getElementsByTagName('LineString')) { const c = coords(ls.getElementsByTagName('coordinates')[0]?.textContent || ''); if (c.length > 1) tracks.push({ name, coords: c }); }
    for (const pt of pm.getElementsByTagName('Point')) { const c = coords(pt.getElementsByTagName('coordinates')[0]?.textContent || '')[0]; if (c) waypoints.push({ name, lon: c[0], lat: c[1], ele: c[2] }); }
    for (const gx of pm.getElementsByTagNameNS('*', 'Track')) { const c = [...gx.getElementsByTagNameNS('*', 'coord')].map((e) => e.textContent.trim().split(/\s+/).map(Number)).map((c) => [c[0], c[1], c[2] ?? null, null]); if (c.length > 1) tracks.push({ name, coords: c }); }
  }
  return { tracks, waypoints };
}
function parseGeoJSON(text, fileName) {
  const g = JSON.parse(text); const tracks = [], waypoints = [];
  const feats = g.type === 'FeatureCollection' ? g.features : g.type === 'Feature' ? [g] : [{ geometry: g, properties: {} }];
  for (const f of feats) {
    const name = f.properties?.name || f.properties?.title || fileName, geom = f.geometry; if (!geom) continue; // Gaia GeoJSON uses title
    const c3 = (c) => [c[0], c[1], c[2] ?? null, null];
    if (geom.type === 'Point') waypoints.push({ name, lon: geom.coordinates[0], lat: geom.coordinates[1], ele: geom.coordinates[2] ?? null, notes: f.properties?.notes || f.properties?.description || '' });
    if (geom.type === 'MultiPoint') geom.coordinates.forEach((c, i) => waypoints.push({ name: `${name} ${i + 1}`, lon: c[0], lat: c[1], ele: c[2] ?? null }));
    if (geom.type === 'GeometryCollection') { const sub = parseGeoJSON(JSON.stringify({ type: 'FeatureCollection', features: geom.geometries.map((g) => ({ type: 'Feature', properties: f.properties, geometry: g })) }), name); tracks.push(...sub.tracks); waypoints.push(...sub.waypoints); }
    if (geom.type === 'LineString') tracks.push({ name, coords: geom.coordinates.map(c3) });
    if (geom.type === 'MultiLineString') geom.coordinates.forEach((l, i) => tracks.push({ name: `${name} ${i + 1}`, coords: l.map(c3) }));
  }
  return { tracks, waypoints };
}
async function importFiles(files) {
  let nt = 0, nw = 0;
  // Gaia GPS "export folder" and Google Earth .kmz arrive as zip archives — unpack them first.
  const expanded = [];
  for (const file of files) {
    if (/\.(zip|kmz)$/i.test(file.name)) {
      try { const inner = filesFromZip(await file.arrayBuffer()); if (!inner.length) toast(`${file.name}: no GPX/KML/GeoJSON inside`); for (const x of inner) expanded.push({ name: x.name, text: async () => x.text }); }
      catch (e) { toast(`${file.name}: ${e.message}`); }
    } else expanded.push(file);
  }
  act.log('data', `import ${expanded.length} file(s)`, expanded.map((f) => f.name).slice(0, 20));
  for (const file of expanded) {
    try {
      const text = await file.text(), base = file.name.replace(/\.\w+$/, '');
      if (/\.json$/i.test(file.name) && text.includes('"rimalBackup"')) { await restoreBackup(JSON.parse(text)); continue; }
      const { tracks, waypoints } = /\.kml$/i.test(file.name) ? parseKML(text, base) : /\.(geo)?json$/i.test(file.name) ? parseGeoJSON(text, base) : parseGPX(text, base);
      for (const t of tracks) {
        const rec = { id: store.uid(), kind: 'import', name: t.name, created: t.coords[0][3] || Date.now(), coords: t.coords, stats: { dist: pathLength(t.coords) }, color: TRACK_COLORS[(state.tracks.length + 2) % TRACK_COLORS.length], visible: true };
        await store.put('tracks', rec); state.tracks.push(rec); nt++;
      }
      for (const w of waypoints) { const rec = { id: store.uid(), icon: 'pin', ...w, created: Date.now(), color: '#2f9bff', alertRadius: 0 }; await store.put('waypoints', rec); state.waypoints.push(rec); nw++; }
    } catch (e) { toast(`${file.name}: ${e.message}`); }
  }
  refreshOverlays();
  if (nt || nw) { toast(`Imported ${nt} track(s), ${nw} waypoint(s)`); libTab = nt ? 'imports' : 'wpts'; }
  tripsSheet();
}
async function exportGPX(data, filename) {
  const where = await native.saveText(filename, toGPX(data, filename.replace(/\.gpx$/, '')));
  toast(where ? `Saved to ${where}` : `Exported ${filename}`, 5000);
}
const dateStamp = () => new Date().toISOString().slice(0, 10);

async function backup() {
  const settings = { ...S }; delete settings.updateToken;
  const kv = {};
  for (const k of ['fuellog', 'service', 'checklist']) { const v = await store.get('kv', k); if (v != null) kv[k] = v; }
  const data = { rimalBackup: 3, at: new Date().toISOString(), tracks: state.tracks, waypoints: state.waypoints, areas: state.areas, settings, kv };
  const where = await native.saveText(`rimal-backup-${dateStamp()}.json`, JSON.stringify(data));
  toast(where ? `Backup saved to ${where}` : 'Backup downloaded', 5000);
}
function backupSheet() {
  const areas = state.areas.filter((a) => a.tiles || a.done);
  openSheet('Backup & restore', `
    <h3>Your data</h3>
    <p class="note">One small file with all trips, routes, waypoints, settings, the <b>fuel log</b>, the <b>service checklist</b> and the trip checklist. Saved in <b>Documents/Rimal</b>, so it survives an uninstall. Restore it here on this or another unit.</p>
    <div class="btns"><button class="primary" data-a="b">💾 Save data backup</button><button class="btn" data-a="r">Restore from file</button></div>
    <h3>Downloaded areas</h3>
    <p class="note">Save an area as a map file in Documents/Rimal. It survives an uninstall, and you can copy it to a USB stick and import it on the car screen like the other map files (Maps → Updates &amp; files → Import). The big region map packs download again from Maps → Map regions, so they are not copied again.</p>
    ${areas.length ? areas.map((a) => `<div class="row"><div class="grow"><div class="title">${esc(a.name)}</div><div class="sub">up to zoom ${a.maxZoom} · ${(a.tiles || a.done || 0).toLocaleString()} tiles · ${gb(a.bytes)}</div></div><button class="btn sm" data-a="xa" data-id="${a.id}">⤓ Save as map file</button></div>`).join('') : '<div class="empty">No downloaded areas yet.</div>'}
    <div class="progress" id="xProg" hidden><div></div></div><p id="xTxt" class="note"></p>`, {
    b: backup, r: () => pickFile('.json,application/json', importFiles, false),
    xa: (id) => exportArea(state.areas.find((x) => x.id === id)),
  });
}
async function exportArea(area) {
  const bar = $('xProg'), txt = $('xTxt'); bar.hidden = false;
  const slug = area.name.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 24) || 'area';
  const date = new Date().toISOString().slice(0, 10).replace(/-/g, '');
  const saved = [];
  try {
    for (const layer of area.layers || ['sat']) {
      const kind = layer === 'sat' ? 'satellite' : 'terrain';
      const name = `ksa-${kind}-area-${slug}-${date}.pmtiles`;
      txt.textContent = `Preparing ${kind === 'satellite' ? 'imagery' : 'terrain'}…`;
      const w = await native.binaryWriter(name);
      const res = await writePMTiles({
        tiles: tiles.areaTileList(area, layer), read: (z, x, y) => tiles.readStoredTile(layer, area.source, z, x, y), write: (u8) => w.write(u8),
        meta: { name: `${area.name} (${kind})`, rimal_kind: kind, attribution: layer === 'sat' ? tiles.SAT_SOURCES[area.source]?.attribution || '' : 'Terrain: Mapzen / AWS terrain tiles', ...(layer === 'dem' ? { encoding: 'terrarium' } : {}) },
        bounds: area.bbox, tileType: layer === 'sat' ? 3 : 2,
        onProgress: (p) => { bar.firstChild.style.width = `${p * 100}%`; txt.textContent = `Saving ${kind}… ${Math.round(p * 100)}%`; },
      }).catch((e) => { if (/no stored tiles/.test(e.message)) return null; throw e; });
      if (res) saved.push(`${await w.close()} (${gb(res.bytes)})`);
    }
    act.log('data', `area exported: ${area.name}`, saved);
    txt.innerHTML = saved.length ? `✅ Saved:<br>${saved.map(esc).join('<br>')}` : 'Nothing stored for this area yet.';
  } catch (e) { txt.textContent = `Could not save: ${e.message}`; act.log('error', `area export failed: ${e.message}`); }
}
async function restoreBackup(b) {
  if (!(await confirmBox(`Restore backup from ${new Date(b.at).toLocaleString()}? Trips and waypoints are merged with what is on this device.`))) return;
  for (const t of b.tracks || []) { await store.put('tracks', t); if (!state.tracks.some((x) => x.id === t.id)) state.tracks.push(t); }
  for (const w of b.waypoints || []) { await store.put('waypoints', w); if (!state.waypoints.some((x) => x.id === w.id)) state.waypoints.push(w); }
  for (const k of ['units', 'coordFormat', 'fields', 'fuelRange', 'pitchWarn', 'rollWarn', 'updateRepo', 'satSource', 'mapMode', 'lang', 'tankL', 'odometer', 'voice', 'tint', 'tintDim', 'roadSnap', 'gpsLearn', 'vehicleIcon', 'vehicleColor', 'hikeIcon', 'hikeColor', 'tripPeople', 'tripDays', 'packSkip', 'roadRoute', 'avoidTracks', 'routingAsked', 'regions']) if (b.settings?.[k] != null) setS(k, b.settings[k]);
  // Fuel log, service checklist and trip checklist (backups from version 4.1 on).
  for (const [k, v] of Object.entries(b.kv || {})) {
    if (k === 'fuellog') { const cur = (await store.get('kv', 'fuellog')) || []; const ids = new Set(cur.map((x) => x.id)); await store.put('kv', [...cur, ...v.filter((x) => !ids.has(x.id))], 'fuellog'); }
    else await store.put('kv', v, k);
  }
  refreshOverlays(); renderFields(); updateDash();
  toast(`Restored ${b.tracks?.length || 0} trips/routes, ${b.waypoints?.length || 0} waypoints${b.kv?.fuellog ? `, ${b.kv.fuellog.length} fill-ups` : ''}${b.kv?.service ? ', service checklist' : ''}`, 6000);
}

/* ---------- Maps, imagery, downloads, updates ---------- */
const gb = (b) => (b > 1e9 ? (b / 1e9).toFixed(2) + ' GB' : b > 1e6 ? (b / 1e6).toFixed(0) + ' MB' : Math.max(0, Math.round((b || 0) / 1e3)) + ' KB');
let mapsTab = 'view';
async function mapsSheet() {
  const inst = installedVersions();
  const files = Object.values(state.maps).sort((a, b) => a.kind.localeCompare(b.kind) || b.version.localeCompare(a.version));
  const ss = tiles.SAT_SOURCES;
  const tab = {
    view: `
      <div class="btns" style="margin:0 0 12px"><button class="primary" data-a="regions">🌍 Map regions — ${[...wantedRegions()].map(regionName).join(', ') || 'none yet'}</button></div>
      <div class="field"><label>Map view</label>${segHtml('mapMode', [['hybrid', '🛰 Satellite + roads'], ['satellite', '🛰 Satellite only'], ['topo', '🗺 Topo map']])}</div>
      <label class="toggle"><span>3D terrain</span><input type="checkbox" id="m3d" ${S.terrain3d ? 'checked' : ''}></label>
      <label class="toggle"><span>Terrain shading (hillshade)</span><input type="checkbox" id="mHill" ${S.hillshade ? 'checked' : ''}></label>
      <label class="toggle"><span>Contour lines</span><input type="checkbox" id="mCont" ${S.contours ? 'checked' : ''}></label>
      <div class="field" style="margin-top:10px"><label>Imagery brightness / opacity</label><input type="range" id="mSatOp" min="0.3" max="1" step="0.05" value="${S.satOpacity}"></div>
      <div class="field"><label>Colours</label>${segHtml('night', [['false', '☀ Day'], ['true', '☾ Night']])}</div>
      <div class="field"><label>Map labels</label>${segHtml('lang', [['en', 'English'], ['ar', 'العربية']])}</div>
      <label class="toggle"><span>Show saved trips</span><input type="checkbox" id="mTracks" ${S.showSavedTracks ? 'checked' : ''}></label>
      <label class="toggle"><span>Show waypoints</span><input type="checkbox" id="mWpts" ${S.showWaypoints ? 'checked' : ''}></label>`,
    imagery: `
      <div class="field"><label>Satellite imagery source</label>${Object.entries(ss).filter(([k]) => !remote.imageryOff(k) || S.satSource === k).map(([k, s]) => `<label class="radio"><input type="radio" name="satsrc" value="${k}" ${S.satSource === k ? 'checked' : ''}><span><b>${s.name}</b><br><small>${s.licence}</small></span></label>`).join('')}</div>
      <div class="field" ${S.satSource === 'custom' ? '' : 'hidden'} id="customWrap"><label>Custom URL ({z} {x} {y})</label><input type="text" id="mCustom" value="${esc(S.customSatUrl)}" placeholder="https://example.com/tiles/{z}/{x}/{y}.jpg"></div>
      <label class="toggle"><span>Keep every tile I view online, for offline use</span><input type="checkbox" id="mCache" ${S.cacheWhileBrowsing ? 'checked' : ''}></label>
      <div class="btns" style="margin:14px 0"><button class="primary" data-a="area">⬇ Download this area for offline</button></div>
      <p class="note" id="cacheCount">Counting stored tiles…</p>
      <h3>Downloaded areas</h3>
      ${state.areas.length ? state.areas.map((a) => `<div class="row"><div class="grow"><div class="title">${esc(a.name)}</div><div class="sub">${a.layers.map((l) => (l === 'sat' ? 'imagery z' + a.maxZoom : 'terrain')).join(' + ')} · ${a.tiles.toLocaleString()} tiles · ${gb(a.bytes)} · ${new Date(a.updated || a.created).toLocaleDateString()}${a.failed ? ` · ${a.failed} missing` : ''}${a.status && a.status !== 'complete' ? ' · <b style="color:#ffb020">not finished</b>' : ''}</div></div><button class="btn sm" data-a="aview" data-id="${a.id}">View</button>${a.status && a.status !== 'complete' ? `<button class="primary sm" data-a="acont" data-id="${a.id}">▶ Continue</button>` : `<button class="btn sm" data-a="arefresh" data-id="${a.id}">Update</button>`}<button class="btn sm danger" data-a="adel" data-id="${a.id}">✕</button></div>`).join('') : '<div class="empty">No areas downloaded yet. Pan to where you will drive, then tap Download.</div>'}`,
    updates: `
      <p class="note">New map versions are built every month in the cloud. When this unit is online, Rimal checks for them and installs them in the background. <b>The previous version is always kept</b>, so you still have full detail offline if a download fails or is incomplete.</p>
      <div class="field"><label>Update source (GitHub repository “owner/name”)</label><input type="text" id="uRepo" value="${esc(S.updateRepo)}" placeholder="yourname/rimal"></div>
      <div class="field"><label>Access token (only for a private repository)</label><input type="text" id="uTok" value="${S.updateToken ? '••••••••' : ''}" placeholder="optional"></div>
      <div class="field"><label>Automatic updates</label>${segHtml('autoUpdate', [['wifi', 'On Wi-Fi'], ['any', 'Any connection'], ['off', 'Off']])}</div>
      <div class="btns" style="margin-bottom:12px"><button class="primary" data-a="regions">🌍 Map regions</button><button class="btn" data-a="check">⟳ Check for updates now</button><button class="btn" data-a="import">📁 Import map files from USB</button></div>
      <p class="note">${state.update.msg || (S.lastUpdateCheck ? 'Last checked ' + new Date(S.lastUpdateCheck).toLocaleString() : 'Not checked yet')}</p>
      ${[...new Set([...(wantedRegions().has('ksa') ? Object.keys(packs.KINDS) : []), ...Object.keys(state.remote || {}).filter((k) => wantedRegions().has(state.remote[k].area || 'ksa')), ...Object.keys(inst)])].sort().map((k) => {
        const v = inst[k] || []; const r = state.remote?.[k];
        const skip = (S.packSkip || []).includes(k);
        if (k === 'routing' && !S.routingAsked && !v.length) return `<div class="row"><div class="grow"><div class="title">${packs.label(k)}</div><div class="sub">Optional${r ? ` · ${gb(r.size)} download` : ''} · directions along roads and streets, spoken turn by turn</div></div><button class="primary sm" data-a="routeoffer">Choose…</button></div>`;
        return `<div class="row"><div class="grow"><div class="title">${packs.label(k)}</div><div class="sub">${v.length ? 'In use: ' + fmtVer(v[0]) + (v[1] ? ' · backup: ' + fmtVer(v[1]) : '') : 'Not installed'}${r ? ` · latest online: ${fmtVer(r.version)} (${gb(r.size)})` : ''}${skip ? ' · <b>not downloaded</b>' : ''}</div></div><label class="toggle mini" title="Download and update this pack"><input type="checkbox" data-pack="${k}" ${skip ? '' : 'checked'}></label></div>`;
      }).join('')}
      <h3>Files on this unit</h3>
      ${files.length ? files.map((m) => `<div class="row"><div class="grow"><div class="title">${esc(m.name)}</div><div class="sub">${m.kind === 'routing' ? 'road directions' : `${m.kind} · zoom ${m.minZoom}–${m.maxZoom}`} · ${gb(m.size)}${S.baseMap === m.name ? ' · <b>ACTIVE</b>' : ''}</div></div>${m.kind === 'vector' && S.baseMap !== m.name ? `<button class="btn sm" data-a="usebase" data-id="${m.name}">Use</button>` : ''}<button class="btn sm danger" data-a="mdel" data-id="${m.name}">✕</button></div>`).join('') : '<div class="empty">No offline map files yet</div>'}
      <p class="note" id="mStore"></p>`,
  };
  openSheet('Maps & layers', `
    <div class="tabs">${[['view', 'View'], ['imagery', 'Satellite & areas'], ['updates', 'Updates & files']].map(([k, l]) => `<button data-a="mtab" data-id="${k}" class="${mapsTab === k ? 'on' : ''}">${l}</button>`).join('')}</div>
    ${tab[mapsTab]}
    <div class="progress" id="mProg" hidden><div></div></div>`, {
    mtab: (id) => { mapsTab = id; mapsSheet(); },
    regions: () => regionSheet(),
    set: (id) => { const [k, v] = id.split(':'); setS(k, v === 'true' ? true : v === 'false' ? false : v, ['mapMode', 'night', 'lang'].includes(k)); mapsSheet(); },
    area: () => areaSheet(),
    aview: (id) => { const a = state.areas.find((x) => x.id === id); closeSheet(); unfollow(); map.fitBounds([[a.bbox[0], a.bbox[1]], [a.bbox[2], a.bbox[3]]]); },
    arefresh: (id) => runAreaDownload(state.areas.find((x) => x.id === id), true),
    acont: (id) => { const a = state.areas.find((x) => x.id === id); a.userStopped = false; runAreaDownload(a, false); },
    adel: async (id) => {
      const a = state.areas.find((x) => x.id === id);
      if (!(await confirmBox(`Delete the offline area “${esc(a.name)}”?`))) return;
      const others = state.areas.filter((x) => x.id !== id);
      await tiles.deleteAreaTiles(a, others);
      await store.del('areas', id); state.areas = others; mapsSheet();
    },
    check: () => { saveUpdateFields(); checkUpdates(true); mapsSheet(); },
    routeoffer: () => routingOfferSheet(state.remote?.routing),
    import: () => pickFile('.pmtiles,.json,.rrt,application/octet-stream,*/*', importMapFiles, true),
    usebase: (id) => { S.autoBase = false; store.saveSetting('autoBase', false); setS('baseMap', id, true); mapsSheet(); },
    mdel: async (id) => {
      if (!(await confirmBox(`Delete map file “${esc(id)}” from this unit?`))) return;
      await store.deleteMapFile(id); await loadMaps(); applyStyle(); mapsSheet();
    },
  });
  const on = (id, fn) => { const el = $(id); if (el) el.onchange = fn; };
  on('m3d', (e) => { setS('terrain3d', e.target.checked); applyTerrain(); });
  on('mHill', (e) => setS('hillshade', e.target.checked, true));
  on('mCont', (e) => setS('contours', e.target.checked, true));
  on('mTracks', (e) => { setS('showSavedTracks', e.target.checked); refreshOverlays(); });
  on('mWpts', (e) => { setS('showWaypoints', e.target.checked); refreshOverlays(); });
  on('mCache', (e) => { setS('cacheWhileBrowsing', e.target.checked); tiles.configure({ cacheWhileBrowsing: S.cacheWhileBrowsing }); });
  on('mCustom', (e) => { setS('customSatUrl', e.target.value.trim()); tiles.configure({ customUrl: S.customSatUrl }); applyStyle(); });
  $('sheetBody').querySelectorAll('[data-pack]').forEach((el) => (el.onchange = () => { const k = el.dataset.pack; const set = new Set(S.packSkip || []); el.checked ? set.delete(k) : set.add(k); setS('packSkip', [...set]); if (k === 'routing') { setS('routingAsked', true); if (el.checked) checkUpdates(true); else removeRouting(true); } }));
  on('uRepo', saveUpdateFields); on('uTok', saveUpdateFields);
  const op = $('mSatOp'); if (op) op.oninput = (e) => { S.satOpacity = +e.target.value; if (map.getLayer('satellite')) map.setPaintProperty('satellite', 'raster-opacity', S.satOpacity); store.saveSetting('satOpacity', S.satOpacity); };
  document.querySelectorAll('input[name=satsrc]').forEach((r) => (r.onchange = () => { if (remote.imageryOff(r.value)) { toast(remote.reason(r.value === 'custom' ? 'customImagery' : 'imagery'), 7000); return mapsSheet(); } setS('satSource', r.value); tiles.configure({ satSource: S.satSource }); applyStyle(); mapsSheet(); }));
  if ($('cacheCount')) tiles.cacheStats().then((n) => { if ($('cacheCount')) $('cacheCount').textContent = `${n.toLocaleString()} imagery & terrain tiles stored on this unit.`; });
  store.storageEstimate().then((e) => { if (e && $('mStore')) $('mStore').textContent = `Storage used ${gb(e.usage || 0)} of ${gb(e.quota || 0)} available to the app.`; });
}
function saveUpdateFields() {
  const r = $('uRepo'), t = $('uTok');
  if (r) setS('updateRepo', r.value.trim().replace(/^https?:\/\/github\.com\//, '').replace(/\/$/, ''));
  if (t && t.value && !t.value.startsWith('•')) setS('updateToken', t.value.trim());
  if (t && !t.value) setS('updateToken', '');
}

function areaSheet() {
  if (remote.isOff('areaDownload')) return toast(remote.reason('areaDownload'), 7000);
  const b = map.getBounds();
  const bboxV = [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()];
  const srcMax = tiles.satSource().maxzoom;
  const zooms = [12, 13, 14, 15, 16, 17, 18].filter((z) => z <= srcMax);
  let z = Math.min(srcMax, Math.max(13, Math.round(map.getZoom()) + 2));
  const est = () => {
    const sat = $('aSat').checked ? tiles.countTiles(bboxV, 0, z) : 0;
    const dem = $('aDem').checked ? tiles.countTiles(bboxV, 0, 12) : 0;
    $('aEst').textContent = `${(sat + dem).toLocaleString()} tiles · about ${gb(sat * tiles.AVG_BYTES.sat + dem * tiles.AVG_BYTES.dem)}${sat + dem > 120000 ? ' — large: zoom in or lower the detail' : ''}`;
  };
  openSheet('Download area for offline', `
    <p class="note">Downloads what is on screen now. Source: <b>${tiles.satSource().name}</b>.</p>
    ${srcMax < 18 ? `<p class="note">This imagery stops at zoom ${srcMax} (about 10 m per pixel): dunes, wadis and escarpments are clear; single tracks are not. The terrain layer adds slopes and contours.</p>` : ''}
    <div class="field"><label>Name</label><input type="text" id="aName" value="Area ${state.areas.length + 1}"></div>
    <label class="toggle"><span>Satellite imagery</span><input type="checkbox" id="aSat" checked></label>
    <label class="toggle"><span>Terrain (3D, shading, contours, elevation)</span><input type="checkbox" id="aDem" checked></label>
    <div class="field" style="margin-top:10px"><label>Imagery detail (max zoom)</label><div class="seg" id="aZ">${zooms.map((v) => `<button data-z="${v}" class="${v === z ? 'on' : ''}">z${v}</button>`).join('')}</div></div>
    <p id="aEst"></p>
    <div class="btns"><button class="primary" data-a="start">⬇ Start download</button></div>`, {
    start: () => {
      const layers = [...($('aSat').checked ? ['sat'] : []), ...($('aDem').checked ? ['dem'] : [])];
      if (!layers.length) return;
      const area = { id: store.uid(), name: $('aName').value || 'Area', bbox: bboxV, maxZoom: z, demMaxZoom: 12, layers, source: S.satSource, tiles: 0, bytes: 0, created: Date.now(), status: 'downloading' };
      runAreaDownload(area, false);
    },
  });
  $('aZ').onclick = (e) => { const v = e.target.closest('button')?.dataset.z; if (v) { z = +v; $('aZ').querySelectorAll('button').forEach((x) => x.classList.toggle('on', +x.dataset.z === z)); est(); } };
  $('aSat').onchange = est; $('aDem').onchange = est; est();
}
let areaAbort;
let areaRunning = null;
function areaPill(area, p, s) {
  const el = $('areaPill');
  if (!area) { el.hidden = true; return; }
  el.hidden = false;
  el.innerHTML = `⬇ ${esc(area.name)} · ${Math.round(p * 100)}%${s ? ` · ${s.done.toLocaleString()}/${s.total.toLocaleString()}` : ''}<div class="bar"><div style="width:${p * 100}%"></div></div>`;
  el.onclick = () => areaProgressSheet(area);
}
function areaProgressSheet(area) {
  openSheet(`Downloading “${area.name}”`, `<div class="progress" id="dProg"><div style="width:${(areaRunning?.p || 0) * 100}%"></div></div><p id="dTxt">${areaRunning?.txt || 'Starting…'}</p><p class="note">Close this window and keep using the map — the download carries on and shows its progress on the left. If Rimal is closed or the car is switched off, it continues by itself next time Rimal is open with internet.</p><div class="btns"><button class="primary" data-a="hide">Use the map</button><button class="btn danger" data-a="cancel">Stop download</button></div>`, {
    hide: closeSheet,
    cancel: () => { area.userStopped = true; areaAbort?.abort(); closeSheet(); },
  });
}
async function runAreaDownload(area, refresh, quiet = false) {
  if (areaRunning) return areaProgressSheet(areaRunning.area);
  if (remote.isOff('areaDownload')) return toast(remote.reason('areaDownload'), 7000);
  if (!tiles.isOnline()) return toast('No internet connection — connect to download. Your existing offline data stays in use.');
  areaAbort = new AbortController();
  areaRunning = { area, p: 0, txt: '' };
  // Save the area before downloading, so it can be continued if the car is switched off half-way.
  area.status = 'downloading'; await store.put('areas', area);
  if (!state.areas.some((a) => a.id === area.id)) state.areas.push(area);
  act.log('data', `area download ${refresh ? 'update' : 'start/continue'}: ${area.name}`, { z: area.maxZoom });
  if (!quiet) areaProgressSheet(area);
  areaPill(area, 0);
  let res;
  try { res = await tiles.downloadArea({
    bbox: area.bbox, layers: area.layers, maxZoom: area.maxZoom, demMaxZoom: area.demMaxZoom, signal: areaAbort.signal, force: refresh,
    onProgress: (p, s) => {
      const txt = `${s.done.toLocaleString()} / ${s.total.toLocaleString()} tiles · ${gb(s.bytes)}${s.failed ? ` · ${s.failed} failed` : ''}`;
      areaRunning.p = p; areaRunning.txt = txt; areaPill(area, p, s);
      const bar = document.querySelector('#dProg > div'); if (bar) bar.style.width = `${p * 100}%`; const t = $('dTxt'); if (t) t.textContent = txt;
      if (s.done % 500 === 0) { area.done = s.done; store.put('areas', area); }
    },
  }); } finally { areaRunning = null; areaPill(null); }
  area.tiles = res.total; area.bytes = Math.max(area.bytes || 0, res.bytes); area.failed = res.failed; area.updated = Date.now();
  area.status = res.cancelled || res.failed ? 'partial' : 'complete'; area.done = res.done;
  await store.put('areas', area);
  if (!state.areas.some((a) => a.id === area.id)) state.areas.push(area);
  toast(res.cancelled ? `Stopped — ${res.done.toLocaleString()} tiles kept; tap Continue to carry on` : `“${area.name}” ready offline${res.failed ? ` (${res.failed} tiles could not be fetched)` : ''}`, 6000);
  if (!quiet || $('sheet').hidden === false && $('sheetTitle').textContent.startsWith('Downloading')) { mapsTab = 'imagery'; mapsSheet(); }
  updateNoMapHint();
}
// Carry on with unfinished area downloads by themselves (after a restart, the car being switched off,
// or Android pausing Rimal in the background).
function resumeAreaDownloads(reason) {
  if (areaRunning || !tiles.isOnline()) return;
  // Skip areas that made no progress last time (e.g. tiles the server simply doesn't have).
  const a = state.areas.find((x) => (x.status === 'downloading' || (x.status === 'partial' && !x.userStopped)) && !(x.lastResumeDone != null && x.lastResumeDone === (x.done || 0)));
  if (!a) return;
  a.lastResumeDone = a.done || 0;
  act.log('data', `auto-continue area download “${a.name}” (${reason})`);
  toast(`Continuing the download of “${a.name}”…`, 4000);
  runAreaDownload(a, false, true);
}

async function importMapFiles(files) {
  files = files.filter(Boolean);
  if (!files.length) return;
  const okExt = (f) => /\.(pmtiles|json|rrt)$/i.test(f.name);
  const bad = files.filter((f) => !okExt(f));
  if (bad.length && !(await confirmBox(`${bad.map((f) => esc(f.name)).join(', ')} ${bad.length > 1 ? 'are' : 'is'} not a .pmtiles or .json map file. MBTiles must be converted first (see guide). Try anyway?`))) return;
  const done = [], failed = [];
  for (let i = 0; i < files.length; i++) {
    const file = files[i];
    openSheet('Importing maps', `<p><b>${i + 1} of ${files.length}:</b> ${esc(file.name)} (${gb(file.size)})</p><div class="progress" id="iProg"><div></div></div><p class="note">Copying into the app so it works without the USB stick. Large files take a few minutes — keep Rimal open.</p>`);
    const bar = (p) => { const b = document.querySelector('#iProg > div'); if (b) b.style.width = `${p * 100}%`; };
    try {
      if (/\.json$/i.test(file.name)) {
        const data = JSON.parse(await file.text());
        if (!Array.isArray(data) || !Array.isArray(data[0])) throw new Error('not a Rimal places file');
        const version = packs.versionOf(file.name) !== '00000000' ? packs.versionOf(file.name) : new Date().toISOString().slice(0, 10).replace(/-/g, '');
        await store.put('kv', { version, data }, `poi:${version}`);
        bar(1); done.push(`${file.name} (${data.length.toLocaleString()} places)`);
        continue;
      }
      const res = await store.importMapFile(file, bar);
      const meta = await registerMap(res.name);
      if (meta?.kind === 'routing') setS('routingAsked', true);
      if (!res.persisted) { failed.push(`${file.name}: could not be saved into the app (${res.error?.message || 'storage refused'}) — it works only until Rimal closes. Check free space in Android Settings → Storage.`); state.lastImportFail = `${file.name} could not be saved (${res.error?.message || 'storage refused'})`; }
      else done.push(`${file.name} (${meta.kind})`);
    } catch (e) {
      failed.push(`${file.name}: ${e.message}`);
      await store.deleteMapFile(file.name.replace(/[^\w.\-]+/g, '_')).catch(() => {});
    }
  }
  act.log(failed.length ? 'error' : 'data', `map import: ${done.length} ok, ${failed.length} failed`, { done, failed });
  if (!failed.length) state.lastImportFail = null;
  await loadMaps(); applyStyle(); updateNoMapHint();
  openSheet('Import finished', `${done.length ? `<p>✅ Installed:</p><ul>${done.map((d) => `<li>${esc(d)}</li>`).join('')}</ul>` : ''}${failed.length ? `<p class="warnbox">${failed.map(esc).join('<br>')}</p>` : ''}<p class="note">You can remove the USB stick now.</p><div class="btns"><button class="primary" data-a="ok">OK</button></div>`, { ok: () => { mapsTab = 'updates'; mapsSheet(); } });
}

/* ---------- Tools ---------- */
function toolsSheet() {
  const g = (title, items) => `<h3 class="grouph">${title}</h3><div class="toolgrid">${items.map(([a, i, t, cls]) => `<button data-a="${a}"${cls ? ` class="${cls}"` : ''}><i>${i}</i>${t}</button>`).join('')}</div>`;
  openSheet('Settings & tools', `
    <div class="seg modeseg" role="tablist" aria-label="Mode"><button data-a="drive" class="${S.activity !== 'hike' ? 'on' : ''}">🚙 Driving</button><button data-a="hike" class="${S.activity === 'hike' ? 'on' : ''}">🥾 Hiking</button></div>
    ${g('On the trip', [['plan', '⇢', 'Route planner'], ['measure', '📏', 'Measure'], ['check', '✅', 'Trip checklist'], ['photo', '📷', 'Photo here'], ['readpos', '📣', 'Read my position'], ['stars', '✨', 'Stargazing']])}
    ${g('Vehicle', [['fuel', '⛽', 'Fuel range'], ['flog', '🧾', 'Fuel log'], ['svc', '🔧', 'Service checklist'], ['tilt', '⛰', 'Pitch &amp; roll'], ['batt', '🔋', 'Battery monitor'], ['convoy', '📡', 'Convoy'], ['auto', '🚘', 'Android Auto']])}
    ${g('Conditions &amp; safety', [['wx', '🌡', 'Weather'], ['sun', '☀', 'Sun &amp; time'], ['qibla', '🕋', 'Qibla'], ['sos', 'SOS', 'Emergency', 'sos']])}
    ${g('App', [['settings', '⚙', 'Settings'], ['backup', '💾', 'Backup'], ['appupd', '⬆', 'App update'], ['manual', '📖', 'User manual'], ['about', 'ⓘ', 'About &amp; privacy']])}
    ${g('Help fix problems', [['flag', '🐞', 'Flag issue'], ['act', '📜', 'Activity log'], ['report', '🧪', 'Test report']])}`, {
    auto: carSheet, qibla: qiblaSheet,
    batt: batterySheet, convoy: convoySheet, photo: takePhoto, readpos: () => readPosition(true), about: aboutSheet,
    report: reportSheet, flag: flagIssue, act: () => activitySheet(), check: checklistSheet, stars: starsSheet, flog: fuelLogSheet,
    plan: () => startPlan('route'), measure: () => startPlan('measure'), tilt: tiltSheet, wx: weatherSheet, fuel: fuelSheet, sun: sunSheet,
    sos: sosSheet, settings: settingsSheet, svc: serviceSheet, manual: openManual, appupd: appUpdateSheet,
    backup: backupSheet,
    drive: () => { if (S.activity === 'hike') setActivity('drive'); toolsSheet(); },
    hike: () => { if (S.activity !== 'hike') setActivity('hike'); toolsSheet(); },
  });
}

async function refreshWeather(force = false) {
  if (remote.isOff('weather')) return state.weather;
  const f = state.fix; const p = f ? [f.lon, f.lat] : [map.getCenter().lng, map.getCenter().lat];
  state.weather = await weather(p[0], p[1], force);
  return state.weather;
}
async function weatherSheet() {
  openSheet('Weather', '<p class="note">Loading…</p>');
  const w = await refreshWeather(true);
  if (!w) return openSheet('Weather', '<div class="empty">No forecast yet. It is fetched automatically whenever the unit is online and then kept for offline use.</div>');
  const c = w.data.current, d = w.data.daily;
  const age = (Date.now() - w.at) / 60000;
  openSheet('Weather', `
    <p class="note">${age < 5 ? 'Live' : `Saved forecast from ${fmtDuration(age * 60)} ago — offline`} · ${fmtCoord(w.at_pos[0], w.at_pos[1], 'dd')}</p>
    <div class="grid stats">
      <div class="cell"><label>Now</label><b>${Math.round(c.temperature_2m)}°C</b></div>
      <div class="cell"><label>Sky</label><b>${WX[c.weather_code] || '—'}</b></div>
      <div class="cell"><label>Wind</label><b>${Math.round(c.wind_speed_10m)} km/h ${cardinal(c.wind_direction_10m)}</b></div>
      <div class="cell"><label>Gusts</label><b style="color:${c.wind_gusts_10m > 50 ? 'var(--danger)' : ''}">${Math.round(c.wind_gusts_10m)} km/h</b></div>
      <div class="cell"><label>Visibility</label><b>${c.visibility != null ? fmtDist(c.visibility, S.units) : '—'}</b></div>
    </div>
    ${Math.max(c.temperature_2m, ...d.temperature_2m_max.slice(0, 2)) >= 45 ? '<p class="warnbox">Extreme heat — drive in the cooler hours, watch coolant and transmission temperature, and carry at least 8 L of water per person per day.</p>' : ''}
    ${c.wind_gusts_10m > 50 ? '<p class="warnbox">Strong gusts — risk of blowing sand and low visibility.</p>' : ''}
    <h3>Next days</h3>
    ${d.time.map((t, i) => `<div class="row"><div class="grow"><div class="title">${new Date(t).toLocaleDateString(undefined, { weekday: 'long' })}</div><div class="sub">${Math.round(d.temperature_2m_min[i])}–${Math.round(d.temperature_2m_max[i])}°C · gusts ${Math.round(d.wind_gusts_10m_max[i])} km/h · rain ${d.precipitation_sum[i]} mm</div></div></div>`).join('')}
    <p class="note">Forecast: Open-Meteo.com</p>`);
}
function sunSheet() {
  const f = state.fix; const p = f ? [f.lon, f.lat] : [map.getCenter().lng, map.getCenter().lat];
  const t = sunTimes(p[0], p[1]), tm = sunTimes(p[0], p[1], new Date(Date.now() + 86400000));
  openSheet('Sun & time', `<div class="grid stats">
    <div class="cell"><label>First light</label><b>${hhmm(t.dawn)}</b></div><div class="cell"><label>Sunrise</label><b>${hhmm(t.sunrise)}</b></div>
    <div class="cell"><label>Sunset</label><b>${hhmm(t.sunset)}</b></div><div class="cell"><label>Last light</label><b>${hhmm(t.dusk)}</b></div>
    <div class="cell"><label>Daylight left</label><b>${t.sunset > Date.now() ? fmtDuration((t.sunset - Date.now()) / 1000) : 'after sunset'}</b></div><div class="cell"><label>Tomorrow sunrise</label><b>${hhmm(tm.sunrise)}</b></div></div>
    <label class="toggle"><span>Warn me 45 min before sunset</span><input type="checkbox" id="sunW" ${S.sunsetWarn ? 'checked' : ''}></label>`);
  $('sunW').onchange = (e) => setS('sunsetWarn', e.target.checked);
}
// Emergency numbers by country (from the map region you are in). 112 works from mobile phones in most countries.
// Fuel prices in the local currency of the country you drive in (from the installed regions).
const CURRENCY = { 'Saudi Arabia': 'SAR', 'United Arab Emirates': 'AED', Qatar: 'QAR', India: 'INR', 'United States': 'USD', Australia: 'AUD' };
const cur = () => S.currency || CURRENCY[S.lastCountry] || '';
const money = (v, dp = 2) => `${(+v).toFixed(dp)}${cur() ? ' ' + cur() : ''}`;
// Rough country outlines, used for emergency numbers when no map region is installed yet.
const COUNTRY_SHAPES = [
  ['Qatar', [[50.7, 24.5], [51.7, 24.5], [51.7, 26.2], [50.7, 26.2]]],
  ['United Arab Emirates', [[51.5, 24.2], [52.6, 22.9], [55.2, 22.6], [56.4, 24.0], [56.4, 26.1], [54.0, 24.5], [51.5, 24.4]]],
  ['Saudi Arabia', [[34.6, 28.1], [36.5, 29.4], [37.9, 30.5], [39.2, 32.2], [42.4, 31.1], [44.7, 29.2], [46.5, 29.1], [48.4, 28.5], [48.6, 27.6], [49.9, 26.3], [50.2, 25.8], [50.8, 24.8], [51.6, 24.3], [52.6, 22.9], [55.7, 22.0], [55.0, 20.0], [52.0, 19.0], [49.1, 18.6], [46.4, 17.2], [43.3, 17.5], [42.8, 16.4], [41.7, 17.9], [40.0, 20.2], [38.6, 22.0], [37.5, 24.3], [35.2, 28.0]]],
  // Neighbours inside India's rough outline: no entry here, so they get the general 112.
  ['', [[88.0, 21.6], [88.0, 24.3], [88.7, 26.4], [89.9, 26.3], [92.0, 25.1], [92.7, 21.2], [92.3, 20.6], [89.0, 21.5]]], // Bangladesh
  ['', [[80.0, 28.9], [81.2, 30.4], [85.0, 28.3], [88.2, 27.9], [88.1, 26.4], [85.5, 26.7], [83.0, 27.3], [80.5, 28.6]]], // Nepal
  ['', [[88.7, 27.0], [88.9, 28.0], [91.6, 28.1], [92.1, 26.8]]], // Bhutan
  ['', [[71.0, 30.0], [74.6, 31.0], [74.6, 32.5], [74.5, 34.0]]], // Pakistan near Lahore and Sialkot
  ['India', [[68.1, 23.6], [71.0, 30.0], [74.5, 34.0], [77.8, 35.5], [80.3, 30.3], [88.2, 27.9], [97.4, 28.2], [96.0, 27.2], [95.2, 26.0], [94.6, 24.5], [93.4, 23.0], [92.7, 22.0], [92.2, 21.0], [80.3, 15.0], [77.5, 8.0], [72.8, 18.9], [70.0, 21.0]]],
  ['United States', [[-125, 49.4], [-66.9, 49.4], [-66.9, 24.4], [-125, 24.4]]],
  ['United States', [[-180, 71.5], [-129, 71.5], [-129, 51.0], [-180, 51.0]]],
  ['United States', [[-160.5, 22.4], [-154.7, 22.4], [-154.7, 18.8], [-160.5, 18.8]]],
  ['Australia', [[112.9, -10.0], [153.7, -10.0], [153.7, -43.7], [112.9, -43.7]]],
];
function roughCountry(lon, lat) {
  const inside = (pts) => { let c = false; for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) { const [xi, yi] = pts[i], [xj, yj] = pts[j]; if ((yi > lat) !== (yj > lat) && lon < ((xj - xi) * (lat - yi)) / (yj - yi) + xi) c = !c; } return c; };
  return COUNTRY_SHAPES.find(([, pts]) => inside(pts))?.[0] || null; // '' (a neighbour) → null
}
const EMERGENCY = {
  'Saudi Arabia': [['911', 'Emergency 911'], ['997', 'Red Crescent 997']],
  'United Arab Emirates': [['999', 'Police 999'], ['998', 'Ambulance 998']],
  Qatar: [['999', 'Emergency 999']],
  India: [['112', 'Emergency 112'], ['108', 'Ambulance 108']],
  'United States': [['911', 'Emergency 911']],
  Australia: [['000', 'Emergency 000'], ['112', 'Mobile 112']],
};
function emergencyNumbers() {
  const f = state.fix;
  const r = f && state.index ? packs.regionAt(state.index, f.lon, f.lat) : null;
  const country = r?.country || (f ? roughCountry(f.lon, f.lat) : null);
  if (country && country !== S.lastCountry) setS('lastCountry', country);
  return EMERGENCY[country || (f ? '' : S.lastCountry)] || [['112', 'Emergency 112']];
}
function sosSheet() {
  const f = state.fix;
  const nums = emergencyNumbers();
  if (!f) return openSheet('Emergency', `<p class="warnbox">No GPS fix yet. Move to open sky.</p><div class="btns">${nums.map(([n, l], i) => `<a class="${i ? 'btn' : 'primary'} btnlink" href="tel:${n}">📞 ${l}</a>`).join('')}</div>`);
  const town = nearest([f.lon, f.lat], 'place', 1)[0];
  const text = `EMERGENCY - my location: ${fmtCoord(f.lon, f.lat, 'dd')} (${fmtCoord(f.lon, f.lat, 'dms')}). https://maps.google.com/?q=${f.lat.toFixed(6)},${f.lon.toFixed(6)}${town ? ` ~${fmtDist(town[0])} ${cardinal(bearing(town[1], [f.lon, f.lat]))} of ${town[1][3] || town[1][4]}` : ''}`;
  openSheet('Emergency', `
    <div class="sosbox"><div class="big2">${fmtCoord(f.lon, f.lat, 'dd')}</div><div>${fmtCoord(f.lon, f.lat, 'dms')}</div><div>${fmtCoord(f.lon, f.lat, 'utm')}</div>
    <div>Altitude ${fmtAlt(f.alt ?? state.ground, S.units)} · accuracy ±${fmtDist(f.acc)}</div>
    ${town ? `<div>${fmtDist(town[0], S.units)} ${cardinal(bearing(town[1], [f.lon, f.lat]))} of <b>${esc(town[1][3] || town[1][4])}</b></div>` : ''}</div>
    <div class="btns">${nums.map(([n, l], i) => `<a class="${i ? 'btn' : 'primary'} btnlink" href="tel:${n}">📞 ${l}</a>`).join('')}<a class="btn btnlink" href="sms:?body=${encodeURIComponent(text)}">✉ Send location by SMS</a><button class="btn" data-a="wp">⚑ Save this spot</button></div>
    <div class="btns"><button class="btn" data-a="read">📣 Read my position aloud (for CB / phone)</button></div>
    <p class="note">Read the coordinates to the operator. SMS works with very weak signal — try it even with one bar.</p>`, {
    wp: () => addWaypoint(f.lon, f.lat, f.alt, 'Emergency position'),
    read: () => readPosition(true),
  });
}


/* ---------- USB GPS receiver ---------- */
const nmea = new NmeaParser((f) => { usbLastAt = Date.now(); if (state.usbGps) state.usbGps.fixes++; gps.emit(f); });
function usbGpsText() {
  const u = state.usbGps;
  if (!S.usbGps) return 'Off — using the built-in GPS.';
  if (!u) return 'Starting…';
  if (u.error) return `Not working: ${u.error}`;
  return `${u.name || 'USB GPS'} connected · ${u.fixes} fixes · ${Date.now() - usbLastAt < 3000 ? 'in use' : 'no position yet (needs open sky)'}`;
}
async function startUsbGps(quiet = false) {
  state.usbGps = { fixes: 0 };
  try {
    const r = await native.usbGpsStart((line) => nmea.line(line), S.usbGpsBaud || 9600);
    state.usbGps.name = r?.name; act.log('gps', `USB GPS started: ${r?.name || ''}`);
    if (!quiet) toast('USB GPS connected — Rimal uses it as soon as it has a position', 5000);
  } catch (e) {
    state.usbGps.error = e.message || String(e); act.log('gps', `USB GPS failed: ${state.usbGps.error}`);
    if (!quiet) toast(`USB GPS: ${state.usbGps.error}`, 7000);
  }
}

/* ---------- Battery monitor (BM2 / BM6 Bluetooth clip-on) ---------- */
let battMon = null, battLowSince = null, battAlarmAt = 0, battLogAt = 0;
async function startBattery(quiet = false) {
  if (!S.batteryDevice) return;
  battMon ||= new BatteryMonitor({
    client: window.__rimalBleClient,
    onState: (st, msg) => { state.batteryState = st; act.log('device', `battery monitor ${st}${msg ? ': ' + msg : ''}`); if ($('battState')) batterySheet(); },
    onReading: (r) => {
      state.battery = r;
      const low = S.batteryLow || (S.batteryType === 'lithium' ? 12.8 : 11.9);
      if (Date.now() - battLogAt > 300000) { battLogAt = Date.now(); act.log('device', 'battery', { v: r.volts, soc: r.soc, t: r.tempC }); }
      if (r.volts < low) {
        battLowSince ||= Date.now();
        if (Date.now() - battLowSince > 60000 && Date.now() - battAlarmAt > 3600e3) { battAlarmAt = Date.now(); alertBar(`🔋 Aux battery low · ${r.volts.toFixed(2)} V`); beep(2, 660); }
      } else battLowSince = null;
      if ($('battLive')) $('battLive').innerHTML = battLiveHtml();
      updateDash();
    },
  });
  try { await battMon.connect(S.batteryDevice.id, S.batteryDevice.name); }
  catch (e) { if (!quiet) toast(`Battery monitor: ${e.message || e}`, 6000); }
}
const battLiveHtml = () => {
  const b = state.battery;
  if (!b) return `<p class="note">${state.batteryState === 'connected' ? 'Connected — waiting for the first reading…' : 'No reading yet.'}</p>`;
  return `<div class="big2">${b.volts.toFixed(2)} V</div><div>about ${batteryPercent(b.volts, S.batteryType)}% charged${b.soc != null ? ` · monitor says ${b.soc}%` : ''}${b.tempC != null ? ` · ${b.tempC}°C` : ''}</div><div class="note">Updated ${new Date(b.at).toLocaleTimeString()}</div>`;
};
function batterySheet() {
  const d = S.batteryDevice;
  openSheet('Battery monitor', `
    <p class="note">Shows the voltage of your second (auxiliary) battery from a Bluetooth clip-on monitor of the <b>BM2 / BM6</b> type, and warns you before the fridge drains it. Add the <b>Aux battery</b> field to the dashboard to see it while driving.</p>
    <div class="sosbox" id="battLive" style="border-color:var(--line)">${battLiveHtml()}</div>
    <p id="battState" class="note">${d ? `Monitor: <b>${esc(d.name)}</b> · ${state.batteryState || 'not connected'}` : 'No monitor paired yet.'}</p>
    <div class="btns">${d ? '<button class="btn" data-a="re">↻ Reconnect</button><button class="btn" data-a="forget">Forget monitor</button>' : ''}<button class="primary" data-a="pair">${d ? 'Pair a different monitor' : '＋ Pair monitor'}</button></div>
    <div class="field"><label>Battery type</label>${segHtml('batteryType', [['lead', 'Lead-acid / AGM'], ['lithium', 'Lithium (LiFePO4)']])}</div>
    <div class="field"><label>Warn me below (volts)</label><input id="bLow" type="number" step="0.1" min="10" max="14" value="${S.batteryLow || (S.batteryType === 'lithium' ? 12.8 : 11.9)}"></div>
    <p class="note">The charge % is an estimate from voltage and is only accurate when the battery has rested (nothing charging or running) for a while.</p>`, {
    pair: async () => {
      try {
        const m = new BatteryMonitor({ client: window.__rimalBleClient });
        const dev = await m.pick();
        setS('batteryDevice', { id: dev.deviceId, name: dev.name });
        if (battMon) await battMon.disconnect();
        battMon = null; state.battery = null; act.log('device', `battery monitor paired: ${dev.name}`);
        await startBattery(); batterySheet();
      } catch (e) { if (!/cancel/i.test(String(e?.message || e))) toast(`Could not pair: ${e.message || e}`, 6000); }
    },
    re: () => startBattery(),
    forget: async () => { if (battMon) await battMon.disconnect(); battMon = null; state.battery = null; setS('batteryDevice', null); batterySheet(); },
    set: (id) => { const [k, v] = id.split(':'); setS(k, v); batterySheet(); },
  });
  $('bLow').onchange = (e) => setS('batteryLow', +e.target.value || null);
}

/* ---------- Convoy (Meshtastic LoRa radios) ---------- */
let convoy = null, convoySentAt = 0, convoySentPos = null;
state.convoyMsgs = [];
function convoyClient() { return { requestDevice: async (o) => { await bleInit(); return BleClient.requestDevice(o); }, connect: async (...a) => { await bleInit(); return BleClient.connect(...a); }, disconnect: (...a) => BleClient.disconnect(...a), read: (...a) => BleClient.read(...a), write: (...a) => BleClient.write(...a), startNotifications: (...a) => BleClient.startNotifications(...a) }; }
async function startConvoy(quiet = false) {
  if (!S.convoyDevice) return;
  convoy ||= new Convoy({
    client: window.__rimalConvoyClient || convoyClient(),
    log: (m, x) => act.log('convoy', m, x),
    onState: (st, msg) => { state.convoyState = st; act.log('convoy', `radio ${st}${msg ? ': ' + msg : ''}`); if ($('cvState')) $('cvState').textContent = convoyStateText(); },
    onMember: (m) => { refreshConvoy(); if ($('cvList')) $('cvList').innerHTML = convoyListHtml(); updateDash(); },
    onText: (t) => {
      if (t.text.startsWith(t.name + ': ')) t.text = t.text.slice(t.name.length + 2);
      state.convoyMsgs.unshift(t); state.convoyMsgs.length = Math.min(state.convoyMsgs.length, 50);
      act.log('convoy', `message from ${t.name}: ${t.text}`);
      toast(`📡 ${t.name}: ${t.text}`, 8000); say(`Message from ${t.name}: ${t.text}`, true); beep(1, 990);
      if ($('cvMsgs')) $('cvMsgs').innerHTML = convoyMsgsHtml();
    },
  });
  try { await convoy.connect(S.convoyDevice.id); if (state.fix) convoyTick(state.fix, true); }
  catch (e) { state.convoyState = 'error'; if (!quiet) toast(`Convoy radio: ${e.message || e}`, 6000); act.log('convoy', `connect failed: ${e.message || e}`); }
}
function convoyTick(f, force = false) {
  if (!convoy?.deviceId || state.convoyState !== 'connected' || !f || f.acc > 100) return;
  const every = (S.convoyEvery || 30) * 1000;
  const moved = convoySentPos ? distance(convoySentPos, [f.lon, f.lat]) : Infinity;
  if (!force && Date.now() - convoySentAt < every) return;
  if (!force && moved < 15 && Date.now() - convoySentAt < 5 * every) return; // parked: send less often
  convoySentAt = Date.now(); convoySentPos = [f.lon, f.lat];
  convoy.sendPosition(f, S.convoyName || 'Rimal').catch((e) => act.log('convoy', `send failed: ${e.message || e}`));
}
function convoyMembers() { return [...(convoy?.members.values() || [])].filter((m) => m.lat != null); }
function refreshConvoy() {
  if (!src('convoy')) return;
  src('convoy').setData(fc(convoyMembers().map((m) => ({ type: 'Feature', properties: { label: m.name, stale: Date.now() - m.at > 600000 }, geometry: { type: 'Point', coordinates: [m.lon, m.lat] } }))));
}
const ago = (t) => { const s = (Date.now() - t) / 1000; return s < 90 ? `${Math.round(s)} s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`; };
function convoyStateText() { const d = S.convoyDevice; return d ? `Radio: ${d.name} · ${state.convoyState || 'not connected'}` : 'No radio paired yet.'; }
function convoyListHtml() {
  const f = state.fix, ms = convoyMembers().sort((a, b) => b.at - a.at);
  if (!ms.length) return '<p class="note">No other cars heard yet. Positions appear when the other radios are on the same channel and in range.</p>';
  return ms.map((m) => `<div class="row"><div class="grow"><div class="title">${esc(m.name)}${m.rimal ? '' : ' <span class="note">(Meshtastic)</span>'}</div><div class="sub">${f ? `${fmtDist(distance([f.lon, f.lat], [m.lon, m.lat]), S.units)} ${cardinal(bearing([f.lon, f.lat], [m.lon, m.lat]))} · ` : ''}${m.speed != null ? `${fmtSpeed(m.speed, S.units)} ${speedUnit(S.units)} · ` : ''}${ago(m.at)}</div></div><button class="primary sm" data-a="go" data-id="${m.num}">Go to</button></div>`).join('');
}
function convoyMsgsHtml() { return state.convoyMsgs.slice(0, 8).map((t) => `<div><b>${esc(t.name)}</b> ${esc(t.text)} <span class="note">${ago(t.at)}</span></div>`).join('') || '<p class="note">No messages yet.</p>'; }
const QUICK_MSGS = ['Stuck — need help', 'Stopping', 'Wait for me', 'All OK', 'Fuel stop', 'Puncture', 'Turning back'];
function convoySheet() {
  if (remote.isOff('convoy')) return toast(remote.reason('convoy'), 7000);
  const d = S.convoyDevice;
  openSheet('Convoy', `
    <p class="note">See the other cars in your group on the map with no phone signal. Each car needs a <b>Meshtastic LoRa radio</b> on the same channel; Rimal connects to yours over Bluetooth and shares your position every ${S.convoyEvery || 30} s. Range is a few km in open desert and each radio relays for the others.</p>
    <p id="cvState" class="note">${convoyStateText()}</p>
    <div class="btns">${d ? '<button class="btn" data-a="re">↻ Reconnect</button><button class="btn" data-a="forget">Forget radio</button>' : ''}<button class="primary" data-a="pair">${d ? 'Pair a different radio' : '＋ Pair radio'}</button></div>
    <div class="field"><label>This car's name on the map</label><input id="cvName" type="text" value="${esc(S.convoyName || '')}" placeholder="e.g. Blue Patrol"></div>
    <div class="field"><label>CB channel for this trip (read out with your position)</label><input id="cvCb" type="text" value="${esc(S.cbChannel || '')}" placeholder="e.g. 19"></div>
    <h3>Cars</h3><div id="cvList">${convoyListHtml()}</div>
    <h3>Quick messages</h3><div class="chips">${QUICK_MSGS.map((m, i) => `<button class="btn" data-a="qm" data-id="${i}">${esc(m)}</button>`).join('')}<button class="btn" data-a="qmc">✎ Other…</button></div>
    <div id="cvMsgs" class="actlog">${convoyMsgsHtml()}</div>
    <p class="note">First-time radio setup (once, in the free Meshtastic app): set the region to <b>EU_868</b> and give every car's radio the same private channel name and key. Grey cars have not been heard for 10 minutes.</p>`, {
    pair: async () => {
      try {
        const dev = await new Convoy({ client: window.__rimalConvoyClient || convoyClient() }).pick();
        if (convoy) await convoy.disconnect();
        convoy = null; setS('convoyDevice', { id: dev.deviceId, name: dev.name }); act.log('convoy', `radio paired: ${dev.name}`);
        await startConvoy(); convoySheet();
      } catch (e) { if (!/cancel/i.test(String(e?.message || e))) toast(`Could not pair: ${e.message || e}`, 6000); }
    },
    re: async () => { if (convoy) await convoy.disconnect(); convoy = null; await startConvoy(); convoySheet(); },
    forget: async () => { if (convoy) await convoy.disconnect(); convoy = null; setS('convoyDevice', null); refreshConvoy(); convoySheet(); },
    go: (id) => { const m = convoy?.members.get(+id); if (m) { closeSheet(); startGoto([m.lon, m.lat], m.name); } },
    qm: (i) => sendConvoyText(QUICK_MSGS[+i]),
    qmc: async () => { const t = await prompt('Message to the convoy', 'Short text (sent to every car on the channel)', ''); if (t) sendConvoyText(t); },
  });
  $('cvName').onchange = (e) => setS('convoyName', e.target.value.trim());
  $('cvCb').onchange = (e) => setS('cbChannel', e.target.value.trim());
}
async function sendConvoyText(text) {
  if (!convoy?.deviceId || state.convoyState !== 'connected') return toast('Convoy radio not connected', 4000);
  try { await convoy.sendText(`${S.convoyName ? S.convoyName + ': ' : ''}${text}`); state.convoyMsgs.unshift({ name: 'You', text, at: Date.now() }); if ($('cvMsgs')) $('cvMsgs').innerHTML = convoyMsgsHtml(); act.log('convoy', `message sent: ${text}`); toast('Sent to the convoy'); }
  catch (e) { toast(`Not sent: ${e.message || e}`, 5000); }
}



/* ---------- Android Auto ---------- */
let carInfo = null, carInfoAt = 0, carSentAt = 0, carStyleSent = null;
const TURN_ANGLE = { left: -90, right: 90, 'sharp left': -135, 'sharp right': 135, 'keep left': -30, 'keep right': 30, uturn: 180, arrive: 0, merge: -20, straight: 0 };
function carStyle(dir) {
  const theme = S.night ? 'dark' : 'light';
  const layers = pmLayers('protomaps', namedFlavor(theme), { lang: S.lang });
  // The car map engine can't read the web map's multi-script label formatting: use plain names there.
  const nameKey = S.lang === 'ar' ? 'name:ar' : 'name:en';
  for (const l of layers) {
    const tf = l.layout?.['text-field'];
    if (tf && /format|is-supported-script|pgf:/.test(JSON.stringify(tf))) l.layout['text-field'] = ['to-string', ['coalesce', ['get', nameKey], ['get', 'name'], '']];
    // Font folders on the car side have no spaces ("NotoSansRegular"); some layers pick the font with an expression.
    const noSpace = (v) => (Array.isArray(v) ? v.map(noSpace) : typeof v === 'string' && v.startsWith('Noto Sans') ? v.replace(/ /g, '') : v);
    if (l.layout?.['text-font']) l.layout['text-font'] = noSpace(l.layout['text-font']);
  }
  for (const l of layers) if (l.id === 'roads_other') l.paint = { ...l.paint, 'line-color': S.night ? '#a5703f' : '#9a5b22', 'line-width': ['interpolate', ['exponential', 1.6], ['zoom'], 12, 1.2, 18, 6] };
  // Fonts and map symbols are read straight from the app package (asset://), the map from the car copy.
  return { version: 8, glyphs: `file://${dir}/fonts/{fontstack}/{range}.pbf`, sprite: `asset://public/assets/sprites/${theme}`, sources: { protomaps: { type: 'vector', url: `pmtiles://file://${dir}/ksa-map.pmtiles` } }, layers };
}
async function carSync() {
  if (!native.isNative) return;
  if (!carInfo || Date.now() - carInfoAt > 10000) { carInfo = await native.carStatus(); carInfoAt = Date.now(); if (!carInfo) return; }
  if (carInfo.mapBytes && carStyleSent !== `${S.night}|${S.lang}`) { carStyleSent = `${S.night}|${S.lang}`; native.carSetStyle(carStyle(carInfo.dir)); }
  if (!carInfo.connected && Date.now() - carSentAt < 10000) return;
  carSentAt = Date.now();
  const thin = (pts, max) => { if (!pts || pts.length <= max) return pts || []; const k = Math.ceil(pts.length / max); return pts.filter((_, i) => i % k === 0 || i === pts.length - 1); };
  const n = state.nav, f = state.fix;
  let nav = null;
  if (n && !n.arrived) {
    const st = n.next;
    if (n.kind === 'road' && st) nav = { active: true, name: n.name, cue: st.text, dist: Math.round(st.left), type: st.type === 'roundabout' ? 'roundabout' : st.type, exit: st.exit || 1, angle: st.type === 'exit' ? (st.side === 'left' ? -45 : 45) : TURN_ANGLE[st.type] ?? 0 };
    else if (f) {
      const tgt = n.kind === 'goto' ? n.target : n.route?.at(-1);
      const d = tgt ? distance([f.lon, f.lat], tgt) : 0, b = tgt ? bearing([f.lon, f.lat], tgt) : 0;
      const head = f.speed > 2 && f.heading != null ? f.heading : null;
      nav = { active: true, name: n.name, cue: `${n.name} — ${head == null ? cardinal(b) : 'straight line'}`, dist: Math.round(d), type: 'straight', angle: head == null ? b : ((b - head + 540) % 360) - 180 };
    }
  }
  const here = f ? [f.lon, f.lat] : null;
  const pts = (S.showWaypoints ? state.waypoints : []).map((w) => ({ lon: w.lon, lat: w.lat, name: w.name, color: w.color || '#e8a33d', d: here ? distance(here, [w.lon, w.lat]) : 0 }))
    .sort((a, b) => a.d - b.d).slice(0, 150)
    .concat(convoyMembers().map((m) => ({ lon: m.lon, lat: m.lat, name: m.name, color: Date.now() - m.at > 600000 ? '#8a8a8a' : '#00c2ff' })));
  native.carUpdate({
    nav, route: n ? thin((n.route || (here && n.target ? [here, n.target] : null))?.map((c) => [c[0], c[1]]), 1500) : [],
    track: thin(state.rec.points.map((p) => [p[0], p[1]]), 1500), points: pts,
    recording: state.rec.active, tripText: state.rec.active ? fmtDist(state.rec.dist, S.units) : '', units: S.units,
  });
}
/* ---------- map regions (worldwide packs) ---------- */
async function addRegion(id) {
  const set = new Set(S.regions || []); set.add(id); setS('regions', [...set]);
  state.noMapDismissed = false; act.log('update', `region added: ${id}`);
  toast(`Downloading ${regionName(id)}…`, 4000);
  await checkUpdates(true);
}
async function removeRegion(id) {
  const files = Object.values(state.maps).filter((m) => packs.regionOfKey(packs.keyOfFile(m.name, m.kind)) === id && (id !== 'ksa' || /^ksa-/.test(m.name)));
  const total = files.reduce((t, m) => t + (m.size || 0), 0);
  if (!(await confirmBox(`Remove ${esc(regionName(id))} from this unit${total ? ` and free ${gb(total)}` : ''}? Your trips and waypoints there are kept.`))) return regionSheet();
  const set = new Set(S.regions || []); set.delete(id); setS('regions', [...set]);
  for (const m of files) await store.deleteMapFile(m.name);
  if (id === 'ksa') { for (const k of (await store.getAllKeys('kv')).filter((k) => String(k).startsWith('poi:'))) await store.del('kv', k); state.poiVersion = null; setPOIs([]); }
  act.log('data', `region removed: ${id} (${gb(total)})`);
  await loadMaps(); applyStyle(); updateNoMapHint(); regionSheet();
}
async function regionSheet() {
  if (!state.index) state.index = await packs.cachedIndex();
  if (!state.index && S.updateRepo) {
    openSheet('Map regions', '<p class="note">Loading the list of regions…</p>');
    try { state.index = await packs.fetchIndex(S.updateRepo); } catch (e) { return openSheet('Map regions', `<p class="warnbox">Could not load the list of regions (${esc(e.message)}). Connect to the internet and try again.</p><div class="btns"><button class="btn" data-a="re">Try again</button></div>`, { re: regionSheet }); }
  }
  const regs = state.index?.regions || [];
  const wanted = wantedRegions();
  const inst = new Set(Object.values(state.maps).map((m) => packs.regionOfKey(packs.keyOfFile(m.name, m.kind))));
  const here = state.fix ? packs.regionAt(state.index, state.fix.lon, state.fix.lat) : null;
  const size = (r) => Object.entries(r.packs || {}).filter(([k]) => k !== 'poi' || r.id === 'ksa').reduce((t, [, p]) => t + (p.size || 0), 0);
  const row = (r) => {
    const on = wanted.has(r.id), have = inst.has(r.id);
    const status = have ? (on ? 'Installed · updated monthly' : 'Installed') : on ? (state.update.busy ? 'Downloading…' : 'Waiting to download') : `${gb(size(r))} download`;
    return `<div class="row"><div class="grow"><div class="title">${esc(r.name)}${here?.id === r.id ? ' · <b>you are here</b>' : ''}</div><div class="sub">${status}</div></div>${on || have ? `<button class="btn sm danger" data-a="rm" data-id="${r.id}">Remove</button>` : `<button class="primary sm" data-a="add" data-id="${r.id}">⬇ Download</button>`}</div>`;
  };
  const byCountry = {};
  for (const r of regs) (byCountry[r.country] ||= []).push(r);
  const countries = Object.keys(byCountry).sort((a, b) => (byCountry[b].some((r) => wanted.has(r.id) || r.id === here?.id) - byCountry[a].some((r) => wanted.has(r.id) || r.id === here?.id)) || a.localeCompare(b));
  openSheet('Map regions', `
    <p class="note">Download the regions where you drive or hike. Each one holds the street &amp; track map, terrain, a satellite overview and road directions, and is updated monthly. Rimal switches to the right region by itself as you move.</p>
    ${here && !wanted.has(here.id) ? `<div class="btns"><button class="primary" data-a="add" data-id="${here.id}">⬇ Download ${esc(here.name)} (${gb(size(here))}) — where you are</button></div>` : ''}
    <p class="note">${state.update.msg || ''}</p>
    ${regs.length ? countries.map((c) => `<details class="ctry" ${byCountry[c].some((r) => wanted.has(r.id) || r.id === here?.id) || countries.length < 3 ? 'open' : ''}><summary><b>${esc(c)}</b> <small>${byCountry[c].length > 1 ? byCountry[c].length + ' regions' : ''}</small></summary>${byCountry[c].map(row).join('')}</details>`).join('') : '<p class="note">No regions are published yet.</p>'}
    <p class="note">Other countries can be added on request. Outside these regions the satellite view still loads online, and <b>Maps → Satellite &amp; areas → Download this area</b> keeps any area for offline use.</p>`, {
    add: (id) => { if (S.autoUpdate === 'off') setS('autoUpdate', 'any'); addRegion(id); regionSheet(); },
    rm: (id) => removeRegion(id),
  });
}

async function carSheet() {
  const info = native.isNative ? await native.carStatus() : null;
  const carReg = (pickByPosition(state.regionMaps) ? packs.regionOfKey(packs.keyOfFile(pickByPosition(state.regionMaps).name, 'vector')) : null) || S.carRegion || 'ksa';
  const mapItem = state.remote?.[carReg === 'ksa' ? 'map' : `${carReg}/map`];
  const have = info?.mapBytes > 0;
  openSheet('Android Auto', `
    <p>Rimal can run on a car screen through <b>Android Auto</b>: your phone draws Rimal’s own offline street map on the car display, with your position, the trip you are recording, your route and turn card, waypoints, convoy cars and a 3D <b>Qibla</b> button.</p>
    ${!info ? '<p class="warnbox">Android Auto works with the Rimal app on an Android phone.</p>' : `
    <p class="sosbox" style="border-color:var(--line)">Car connected now: <b>${info.connected ? 'yes' : 'no'}</b><br>Street map for the car: <b>${have ? gb(info.mapBytes) : 'not prepared'}</b></p>
    <div class="btns">${have ? '<button class="btn danger" data-a="rm">Remove car map</button>' : `<button class="primary" data-a="prep">⬇ Prepare the car map${mapItem ? ` (${gb(mapItem.size)})` : ''}</button>`}</div>
    <label class="toggle"><span>Keep the car map up to date with monthly map updates</span><input type="checkbox" id="carKeep" ${S.carMap ? 'checked' : ''}></label>`}
    <h3>First-time setup on the phone</h3>
    <ol class="note"><li><b>Install Rimal through Google Play.</b> Android Auto only shows map apps that came from Google Play; its “Unknown sources” switch does not cover them. A copy installed from the APK file works on the phone and on Android car screens (head units), but not through Android Auto. Rimal can be installed from a private Google Play test link, which needs no public listing.</li>
    <li>Prepare the car map here (a separate copy of the street map, because the car screen is drawn by Android, not by this app window).</li>
    <li>Plug the phone into the car (or connect wirelessly) and pick <b>Rimal</b> from the Android Auto app list.</li></ol>
    <p class="note">Satellite imagery and terrain stay on the phone screen; the car shows the street and track map. Routes and Go To are started on the phone and appear on the car screen automatically.</p>`, {
    prep: async () => {
      if (!mapItem) { toast('Check for map updates first (Maps → Updates & files), then try again', 6000); return; }
      setS('carMap', true); setS('carRegion', carReg);
      try {
        toast('Downloading the car map…', 4000);
        const uri = await native.download(mapItem.url, 'car-map.pmtiles', (p) => setUpdateMsg(`Car map: ${Math.round(p * 100)}%`));
        await native.carAdoptMap(uri); setUpdateMsg('');
        carInfo = null; carStyleSent = null; act.log('update', 'Android Auto map prepared');
        toast('Car map ready — connect Android Auto and open Rimal', 6000); carSheet();
      } catch (e) { setUpdateMsg(''); toast(`Car map download failed: ${e.message || e}`, 7000); }
    },
    rm: async () => { if (!(await confirmBox(`Remove the car map and free ${gb(info.mapBytes)}?`))) return carSheet(); await native.carRemoveMap(); setS('carMap', false); carInfo = null; carSheet(); },
  });
  if ($('carKeep')) $('carKeep').onchange = (e) => setS('carMap', e.target.checked);
}

/* ---------- Hiking mode ---------- */
let driveFields = null;
async function setActivity(mode) {
  if (state.rec.active && state.rec.points.length > 1) {
    if (!(await confirmBox(`Save the ${S.activity === 'hike' ? 'hike' : 'trip'} you are recording before switching?`))) return;
    await stopRecording();
  }
  setS('activity', mode);
  if (mode === 'hike') {
    driveFields = S.fields; setS('driveFields', S.fields);
    setS('fields', ['trip', 'pace', 'elapsed', 'ascent'].filter((k) => FIELDS[k]).concat(['alt', 'time']).filter((k, i, a) => FIELDS[k] && a.indexOf(k) === i).slice(0, (S.fields || []).length || 4));
  } else if (S.driveFields) setS('fields', S.driveFields);
  act.log('rec', `switched to ${mode === 'hike' ? 'hiking' : 'driving'} mode`);
  document.body.classList.toggle('hiking', mode === 'hike'); refreshMeMarker();
  renderFields(); updateDash();
  if (map.getLayer('current')) { const h = mode === 'hike'; map.setPaintProperty('current', 'line-color', h ? '#ff7a00' : '#e5000b'); map.setPaintProperty('current', 'line-dasharray', h ? [0.01, 2] : [1, 0]); map.setPaintProperty('current-casing', 'line-opacity', h ? 0 : 1); }
  if (mode === 'hike') { toast('🥾 Hiking mode — tap ● Record to track your walk as a dotted line', 6000); if (!state.rec.active) startRecording(); }
  else toast('Driving mode', 3000);
}

/* ---------- Qibla ---------- */
const KAABA = [39.826206, 21.422487];
function qiblaBearing(p) { return bearing(p, KAABA); }
function greatCircle(a, b, n = 64) {
  const r = Math.PI / 180, [l1, p1] = [a[0] * r, a[1] * r], [l2, p2] = [b[0] * r, b[1] * r];
  const d = 2 * Math.asin(Math.sqrt(Math.sin((p2 - p1) / 2) ** 2 + Math.cos(p1) * Math.cos(p2) * Math.sin((l2 - l1) / 2) ** 2));
  if (d < 1e-9) return [a, b];
  const out = [];
  for (let i = 0; i <= n; i++) {
    const f = i / n, A = Math.sin((1 - f) * d) / Math.sin(d), B = Math.sin(f * d) / Math.sin(d);
    const x = A * Math.cos(p1) * Math.cos(l1) + B * Math.cos(p2) * Math.cos(l2), y = A * Math.cos(p1) * Math.sin(l1) + B * Math.cos(p2) * Math.sin(l2), z = A * Math.sin(p1) + B * Math.sin(p2);
    out.push([Math.atan2(y, x) / r, Math.atan2(z, Math.sqrt(x * x + y * y)) / r]);
  }
  return out;
}
const isPhone = () => matchMedia('(max-width: 700px), (max-height: 480px)').matches;
let qiblaTimer = null, qiblaAligned = false, qiblaView = null;
/** Heading of the top of the screen from the compass, corrected for screen rotation (null if none). */
function compassHeading() {
  if (attitude.compass == null || Date.now() - (attitude.compassAt || 0) > 3000) return null;
  return (attitude.compass + (screen.orientation?.angle || 0) + 360) % 360;
}
function qiblaSheet() {
  const f = state.fix, c = map.getCenter();
  const here = f ? [f.lon, f.lat] : [c.lng, c.lat];
  const q = qiblaBearing(here), km = distance(here, KAABA) / 1000;
  qiblaView ||= isPhone() ? 'flat' : '3d';
  src('qibla')?.setData(fc([line(greatCircle(here, KAABA))]));
  act.log('nav', 'qibla opened', { bearing: Math.round(q), view: qiblaView, gps: !!f });
  openSheet('Qibla', `
    <div class="seg"><button class="${qiblaView === 'flat' ? 'on' : ''}" data-a="view" data-id="flat">📱 Phone flat (compass)</button><button class="${qiblaView === '3d' ? 'on' : ''}" data-a="view" data-id="3d">🚙 Car (3D)</button></div>
    <div id="qibla" class="qibla ${qiblaView}"></div>
    <p class="qtext" id="qText"></p>
    <p class="note">Qibla is <b>${Math.round(q)}°</b> from true north (${cardinal(q)}) · Makkah ${Math.round(km).toLocaleString()} km${f ? '' : ' · <b>no GPS yet</b> — using the map centre'}. The green dashed line on the map points the way.</p>
    <p class="note" id="qHint"></p>`, {
    view: (v) => { qiblaView = v; qiblaSheet(); },
  });
  clearInterval(qiblaTimer);
  const draw = () => {
    if (!$('qibla')) { clearInterval(qiblaTimer); src('qibla')?.setData(fc([])); return; }
    const fx = state.fix;
    const moving = fx && fx.speed > 2 && fx.heading != null;
    let head = null, how = '';
    if (qiblaView === 'flat') { head = compassHeading(); how = head == null ? 'nocompass' : 'compass'; }
    else { head = moving ? fx.heading : compassHeading() ?? state.lastHeading ?? null; how = moving ? 'gps' : head != null ? 'compass' : 'north'; }
    const rel = head == null ? q : ((q - head) % 360 + 360) % 360;
    const off = rel > 180 ? rel - 360 : rel;
    const ok = head != null && Math.abs(off) <= 3;
    if (ok && !qiblaAligned) { try { navigator.vibrate?.(120); } catch { /* none */ } }
    qiblaAligned = ok;
    $('qibla').innerHTML = qiblaView === 'flat' ? qiblaFlatSVG(head ?? 0, q, ok, head == null) : qibla3D(rel, ok, head == null);
    $('qText').innerHTML = head == null
      ? (qiblaView === 'flat' ? 'No compass reading — lay the phone flat and move it in a figure-8 to wake the compass.' : `Facing north, qibla is <b>${Math.round(q)}°</b> to the right.`)
      : ok ? '<b style="color:#1fbf6a">✓ You are facing the qibla</b>' : `Turn <b>${Math.abs(Math.round(off))}° ${off > 0 ? 'right ↻' : 'left ↺'}</b>`;
    $('qHint').textContent = qiblaView === 'flat'
      ? 'Hold the phone flat (screen up), away from the car, metal and magnets. If the arrow drifts, move the phone in a figure-8.'
      : how === 'gps' ? 'Direction measured from your driving direction (GPS).' : how === 'compass' ? 'Direction from the compass — park and stay away from strong magnets.' : 'Drive a few metres in a straight line so Rimal knows which way the car faces.';
  };
  draw(); qiblaTimer = setInterval(draw, 150);
}
function qiblaFlatSVG(head, q, ok, none) {
  const ticks = Array.from({ length: 72 }, (_, i) => { const a = i * 5, long = a % 30 === 0; return `<line x1="0" y1="${-118}" x2="0" y2="${long ? -104 : -111}" stroke="currentColor" stroke-width="${long ? 2.5 : 1}" transform="rotate(${a})"/>`; }).join('');
  const lbl = [['N', 0, '#e5484d'], ['E', 90], ['S', 180], ['W', 270]].map(([t, a, col]) => `<text x="0" y="-86" text-anchor="middle" font-size="18" font-weight="800" fill="${col || 'currentColor'}" transform="rotate(${a})">${t}</text>`).join('');
  return `<svg viewBox="-130 -130 260 260" class="${ok ? 'ok' : ''}${none ? ' none' : ''}">
    <circle r="124" fill="none" stroke="${ok ? '#1fbf6a' : 'currentColor'}" stroke-width="${ok ? 6 : 2}" opacity="${ok ? 1 : 0.4}"/>
    <g transform="rotate(${-head})">${ticks}${lbl}
      <g transform="rotate(${q})"><line x1="0" y1="0" x2="0" y2="-96" stroke="#1fbf6a" stroke-width="7" stroke-linecap="round"/>
        <g transform="translate(0,-104)"><rect x="-11" y="-11" width="22" height="22" rx="2" fill="#111" stroke="#d4af37" stroke-width="2.5"/><rect x="-11" y="-5" width="22" height="3.5" fill="#d4af37"/></g></g></g>
    <path d="M0 -70 L12 -40 L0 -48 L-12 -40 Z" fill="currentColor" opacity="0.85"/><circle r="5" fill="currentColor"/></svg>`;
}
function qibla3D(rel, ok, none) {
  // A 3D arrow on a tilted ground disc: up on screen = the car's (or your) forward direction.
  const col = ok ? '#1fbf6a' : '#16a35a';
  return `<div class="q3d"><div class="q3stage"><div class="q3ground">
      <div class="q3ring"></div><div class="q3fwd">▲ ${none ? 'NORTH' : 'AHEAD'}</div>
      <div class="q3arrow" style="transform:rotate(${rel}deg)">
        <div class="q3shaft" style="background:${col}"></div><div class="q3head" style="border-bottom-color:${col}"></div>
        <div class="q3kaaba"><i></i></div>
      </div><div class="q3car"></div></div></div></div>`;
}

/* ---------- Read my position aloud (CB radio, phone) ---------- */
function spellNum(x, dp) { return x.toFixed(dp).replace('-', 'minus ').split('').map((c) => (c === '.' ? ' point ' : c)).join(' ').replace(/\s+/g, ' '); }
function readPosition(force = false) {
  const f = state.fix;
  if (!f) { toast('No GPS position yet'); say('No GPS position yet', force); return; }
  const lat = Math.abs(f.lat), lon = Math.abs(f.lon);
  const town = nearest([f.lon, f.lat], 'place', 1)[0];
  const text = `My position: ${f.lat >= 0 ? 'North' : 'South'} ${spellNum(lat, 4)}. ${f.lon >= 0 ? 'East' : 'West'} ${spellNum(lon, 4)}.${town ? ` About ${spokenDist(town[0])} ${CARD_WORDS[cardinal(bearing(town[1], [f.lon, f.lat]))] || ''} of ${town[1][3] || town[1][4]}.` : ''}${S.cbChannel ? ` On CB channel ${S.cbChannel}.` : ''}`;
  act.log('nav', 'position read aloud');
  toast(`${fmtCoord(f.lon, f.lat, 'dd')}${S.cbChannel ? ' · CB ' + S.cbChannel : ''}`, 8000);
  say(text, true);
}

/* ---------- Photo journal ---------- */
state.photos = [];
async function loadPhotos() { state.photos = (await store.get('kv', 'photos')) || []; }
function refreshPhotos() { src('photos')?.setData(fc(S.showPhotos === false ? [] : state.photos.map((p) => ({ type: 'Feature', properties: { id: p.id }, geometry: { type: 'Point', coordinates: [p.lon, p.lat] } })))); }
function takePhoto() {
  const f = state.fix, c = map.getCenter();
  const at = f ? [f.lon, f.lat] : [c.lng, c.lat];
  const inp = document.createElement('input'); inp.type = 'file'; inp.accept = 'image/*'; inp.capture = 'environment';
  inp.onchange = async () => {
    const file = inp.files?.[0]; if (!file) return;
    try {
      const img = await createImageBitmap(file);
      const k = Math.min(1, 1600 / Math.max(img.width, img.height));
      const cv = document.createElement('canvas'); cv.width = Math.round(img.width * k); cv.height = Math.round(img.height * k);
      cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height);
      const blob = await new Promise((r) => cv.toBlob(r, 'image/jpeg', 0.8));
      const id = store.uid();
      await store.put('kv', blob, 'photo:' + id);
      const rec = { id, lon: at[0], lat: at[1], t: Date.now(), note: '', trip: state.rec.active ? 'current' : null, size: blob.size };
      state.photos.push(rec); await store.put('kv', state.photos, 'photos');
      act.log('data', 'photo added', { kb: Math.round(blob.size / 1024), lon: at[0], lat: at[1], fromGps: !!f });
      refreshPhotos(); toast(f ? 'Photo pinned to your position' : 'Photo pinned to the map centre (no GPS yet)', 4000);
      photoSheet(id);
    } catch (e) { toast(`Could not add the photo: ${e.message || e}`, 6000); }
  };
  inp.click();
}
async function photoSheet(id) {
  const p = state.photos.find((x) => x.id === id); if (!p) return;
  const blob = await store.get('kv', 'photo:' + id);
  const url = blob ? URL.createObjectURL(blob) : '';
  const f = state.fix;
  openSheet('Photo', `
    ${url ? `<img src="${url}" style="width:100%;border-radius:12px;max-height:60vh;object-fit:contain;background:#000">` : '<p class="warnbox">Photo file missing.</p>'}
    <p class="note">${new Date(p.t).toLocaleString()} · ${fmtCoord(p.lon, p.lat, S.coordFormat)}${f ? ` · ${fmtDist(distance([f.lon, f.lat], [p.lon, p.lat]), S.units)} from you` : ''}</p>
    <div class="field"><label>Note</label><input id="phNote" type="text" value="${esc(p.note)}" placeholder="What is here?"></div>
    <div class="btns"><button class="primary" data-a="go">➤ Go to</button><button class="btn" data-a="share">📤 Share</button><button class="btn danger" data-a="del">Delete</button></div>`, {
    go: () => { closeSheet(); startGoto([p.lon, p.lat], p.note || 'Photo'); },
    share: async () => { try { await native.shareText(`rimal-photo-${id}.txt`, `${p.note || 'Photo'} — ${fmtCoord(p.lon, p.lat, 'dd')} https://maps.google.com/?q=${p.lat.toFixed(6)},${p.lon.toFixed(6)}`); } catch (e) { toast(e.message); } },
    del: async () => { if (!(await confirmBox('Delete this photo?'))) return photoSheet(id); state.photos = state.photos.filter((x) => x.id !== id); await store.put('kv', state.photos, 'photos'); await store.del('kv', 'photo:' + id); refreshPhotos(); closeSheet(); },
  });
  $('phNote').onchange = async (e) => { p.note = e.target.value; await store.put('kv', state.photos, 'photos'); };
  setTimeout(() => url && URL.revokeObjectURL(url), 600000);
}

/* ---------- About, safety note and privacy ---------- */
async function aboutSheet() {
  const info = await native.appInfo().catch(() => null);
  openSheet('About Rimal', `
    <p id="aboutVer"><b>Rimal</b> — offline off-road navigator${info?.versionName ? ` · version ${esc(info.versionName)}` : ''}</p>
    <div class="warnbox"><b>Use Rimal at your own risk.</b> Maps, tracks and road directions come from OpenStreetMap and satellite imagery and can be wrong or out of date. Always check the route with your own eyes, drive within your and your vehicle's limits, carry water, fuel and recovery gear, and tell someone where you are going. Don't operate the screen while driving off-road.</div>
    <h3>Privacy</h3>
    <p>Rimal has no account, no ads and no analytics. Your position, trips, photos, logs and settings stay <b>on this device</b>. Rimal goes online only to download map packs and app updates (GitHub), satellite imagery (EOX), terrain (Amazon Web Services open data) and weather (Open-Meteo), and to read a small settings file on the Rimal GitHub page that lets the owner switch a feature off if it ever has to stop. Those requests contain the map area or position needed for the download and nothing else. While you record a trip, follow a route or use Android Auto, Rimal keeps using GPS with the phone locked and shows a notification while it does. The convoy feature sends your position over your own LoRa radio, never the internet.</p>
    <h3>Map data and licences</h3>
    <p class="note">Map data, places and road directions © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap contributors</a>, available under the Open Database License (ODbL). The map packs Rimal publishes are made from this data and are available under the ODbL too.</p>
    <p class="note">Satellite imagery: EOxCloudless <a href="https://cloudless.eox.at">cloudless.eox.at</a> by EOX IT Services GmbH (Contains modified Copernicus Sentinel data 2024), used under CC BY-NC-SA 4.0 for non-commercial use. Rimal's imagery packs carry the same licence.</p>
    <p class="note">Terrain: Mapzen terrain tiles on AWS Open Data — ArcticDEM (PGC, University of Minnesota), Australia (Geoscience Australia, CC BY 4.0), Austria (data.gv.at, CC BY 4.0), Canada (Natural Resources Canada), Europe (EU-DEM, Copernicus), ETOPO1 (NOAA), Mexico (INEGI), New Zealand (LINZ, CC BY 4.0), Norway (Kartverket, CC BY 4.0), United Kingdom (Environment Agency, OGL), United States (USGS 3DEP, GMTED2010, SRTM).</p>
    <p class="note">Weather data by <a href="https://open-meteo.com">Open-Meteo.com</a> (CC BY 4.0).</p>
    <div class="btns"><button class="btn" data-a="lic">Open-source licences</button><button class="primary" data-a="ok">${S.disclaimerOk ? 'Close' : 'I understand'}</button></div>`, {
    ok: () => { setS('disclaimerOk', true); closeSheet(); },
    lic: async () => {
      const txt = await fetch(`${BASE}licenses.txt`).then((r) => r.text()).catch(() => 'The licence list could not be read.');
      openSheet('Open-source licences', `<pre class="lic">${esc(txt)}</pre>`);
    },
  });
  $('aboutVer').onclick = () => { if (++aboutTaps % 7 === 0) shootingStar('You found a shooting star. Make a wish.'); };
}

/* ---------- Activity recorder ---------- */
async function flagIssue() {
  const f = state.fix;
  const note = await prompt('Flag an issue', 'What went wrong? A few words is enough — everything around it is already recorded.', '');
  if (note == null) return;
  act.log('issue', note || '(flagged without a note)', { lon: f?.lon, lat: f?.lat, acc: f?.acc, zoom: +map.getZoom().toFixed(1), gps: $('gpsState').textContent, rec: state.rec.active, nav: state.nav?.name || null, mode: S.mapMode });
  await act.flush();
  toast('Issue flagged — saved in the activity log with everything around it', 5000);
}
async function activitySheet(sel = null) {
  const list = await act.sessions();
  const st = act.stats();
  const fmtT = (t) => new Date(t).toLocaleString(undefined, { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  let detail = '';
  if (sel) {
    const evs = await act.all(sel);
    const shown = evs.filter((e) => e.type !== 'tap' && e.type !== 'screen' && !(e.type === 'gps' && e.msg === 'fix')).slice(-150).reverse();
    const cls = { error: 'color:var(--danger)', issue: 'color:#ffd60a', warn: 'color:#ffb020' };
    detail = `<h3>Key events in this session (newest first)</h3><div class="actlog">${shown.map((e) => `<div style="${cls[e.type] || ''}"><span>${new Date(e.t).toLocaleTimeString()}</span> <b>${e.type}</b> ${esc(e.msg)}</div>`).join('') || '<div class="empty">Nothing notable</div>'}</div>`;
  }
  openSheet('Activity log', `
    <p class="note">Rimal records what happens while you drive — taps, screens, GPS quality and dropouts, map and download problems, navigation, recordings, app speed and every error — on this unit only, for 14 days. Nothing is sent anywhere. When something goes wrong tap <b>🐞 Flag issue</b>; later <b>Export</b> and send the file to whoever looks after your copy of Rimal.</p>
    <label class="toggle"><span>Record activity</span><input type="checkbox" id="aOn" ${S.activityLog !== false ? 'checked' : ''}></label>
    <div class="btns" style="margin:10px 0"><button class="primary" data-a="flag">🐞 Flag issue now</button><button class="btn" data-a="exp">⤓ Export all</button><button class="btn" data-a="send">📤 Send…</button><button class="btn" data-a="clr">Clear</button></div>
    <p class="note">This session: ${st.total} events · ${st.error} errors · ${st.warn} warnings · ${st.issue} flagged</p>
    <h3>Sessions</h3>
    ${list.length ? list.slice(0, 30).map((x) => `<div class="row"><div class="grow"><div class="title">${fmtT(x.from)} → ${new Date(x.to).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' })}${x.id === st.session ? ' · now' : ''}</div><div class="sub">${x.n} events · <span style="color:${x.errors ? 'var(--danger)' : 'inherit'}">${x.errors} errors</span> · ${x.warns} warnings${x.issues ? ` · <b style="color:#ffd60a">${x.issues} flagged</b>` : ''}</div></div><button class="btn" data-a="view" data-id="${x.id}">View</button><button class="btn" data-a="one" data-id="${x.id}">⤓</button></div>`).join('') : '<div class="empty">No activity recorded yet</div>'}
    ${detail}`, {
    flag: flagIssue,
    view: (id) => activitySheet(id),
    exp: () => exportActivity(),
    send: async () => { const evs = await act.all(); try { await native.shareText(`rimal-activity-${dateStamp()}.txt`, act.toText(evs)); } catch (e) { toast(`Could not share: ${e.message}`); } },
    one: (id) => exportActivity(id),
    clr: async () => { if (await confirmBox('Delete the whole activity log?')) { await act.clearAll(); toast('Activity log cleared'); activitySheet(); } },
  });
  $('aOn').onchange = (e) => { setS('activityLog', e.target.checked); act.setEnabled(e.target.checked); };
}
async function exportActivity(sessionId = null) {
  const evs = await act.all(sessionId);
  const head = `Rimal activity log · exported ${new Date().toISOString()} · build ${typeof __BUILD__ !== 'undefined' ? __BUILD__ : 'dev'} · ${navigator.userAgent}\n`;
  const name = `rimal-activity-${sessionId || 'all'}-${dateStamp()}.txt`;
  const where = await native.saveText(name, head + act.toText(evs));
  toast(where ? `Saved ${evs.length} events to ${where}` : `Exported ${evs.length} events`, 6000);
}

/* ---------- Stargazing ---------- */
// Night-vision screen tints. Red keeps your eyes dark-adapted best; amber is a softer alternative.
const TINTS = {
  red: { c: '#ff0000', label: 'Red', note: 'best for night vision' },
  deepred: { c: '#a00000', label: 'Deep red', note: 'darkest — for a fully dark camp' },
  amber: { c: '#ff9500', label: 'Amber', note: 'easier to read, a little less eye-friendly' },
  green: { c: '#22ff55', label: 'Green', note: 'night-goggle look — not good for dark adaptation' },
};
function applyTint() {
  const t = TINTS[S.tint] || TINTS.red;
  document.body.style.setProperty('--tint', t.c);
  document.body.style.setProperty('--tint-dim', String(S.tintDim ?? 0.35));
  document.body.classList.toggle('redmode', !!S.redMode);
  const b = $('bTint'); if (b) { b.classList.toggle('on', !!S.redMode); b.title = `Night-vision screen (${t.label})`; }
}
function setRedMode(on) { setS('redMode', !!on); applyTint(); }
function tintControls() {
  return `<div class="field"><label>Night-vision colour</label><div class="swatches">${Object.entries(TINTS).map(([k, t]) => `<button data-a="tint" data-id="${k}" class="${S.tint === k ? 'on' : ''}" style="background:${t.c}">${t.label}<br><small>${t.note}</small></button>`).join('')}</div></div>
    <div class="field"><label>Extra dimming</label><div class="seg">${[[0, 'None'], [0.2, 'Low'], [0.35, 'Medium'], [0.55, 'High'], [0.7, 'Max']].map(([v, l]) => `<button data-a="tdim" data-id="${v}" class="${Number(S.tintDim) === v ? 'on' : ''}">${l}</button>`).join('')}</div></div>`;
}
const tintHandlers = (reopen) => ({
  tint: (k) => { setS('tint', k); if (!S.redMode) setS('redMode', true); applyTint(); reopen(); },
  tdim: (v) => { setS('tintDim', +v); applyTint(); reopen(); },
});
function starsSheet() {
  const f = state.fix; const p = f ? [f.lon, f.lat] : [map.getCenter().lng, map.getCenter().lat];
  const n = planNight(p[0], p[1]);
  const town = nearest(p, 'place', 1)[0];
  const nights = nextNights(p[0], p[1], 10);
  const stars = (sc) => { const n = Math.round(sc / 2); return `<span title="${sc}/10">${'★'.repeat(n)}<span style="opacity:.22">${'★'.repeat(5 - n)}</span></span>`; };
  const win = (w) => (w ? `${hhmm(new Date(w.from))} – ${hhmm(new Date(w.to))}` : '—');
  openSheet('Stargazing', `
    <div class="grid stats">
      <div class="cell"><label>Tonight</label><b style="color:#ffd60a">${stars(n.score)}</b></div>
      <div class="cell"><label>Moon</label><b>${n.moon.glyph} ${Math.round(n.moon.fraction * 100)}%</b></div>
      <div class="cell"><label>Fully dark</label><b>${hhmm(n.darkStart)} – ${hhmm(n.darkEnd)}</b></div>
      <div class="cell"><label>Moon-free dark</label><b>${n.moonFreeHours.toFixed(1)} h</b></div>
      <div class="cell"><label>Best window</label><b>${win(n.bestWindow)}</b></div>
      <div class="cell"><label>Milky Way core</label><b>${n.milkyWay ? `${win(n.milkyWay)} · ${n.milkyWay.maxAlt}°` : 'not up in the dark'}</b></div>
    </div>
    <p class="note">${n.moon.name}${n.moon.rise ? ` · moonrise ${hhmm(n.moon.rise)}` : ''}${n.moon.set ? ` · moonset ${hhmm(n.moon.set)}` : ''}. “Fully dark” is astronomical night (sun 18° below the horizon).${town ? ` Nearest town: <b>${esc(town[1][3] || town[1][4])}</b>, ${fmtDist(town[0], S.units)} away — 40 km+ from big towns gives the darkest sky.` : ''}</p>
    <label class="toggle"><span><b>Night-vision screen</b> — also on the ☾ map button</span><input type="checkbox" id="redM" ${S.redMode ? 'checked' : ''}></label>
    ${tintControls()}
    <h3>Next 10 nights</h3>
    <div class="nights">${nights.map((x) => `<div class="night"><div>${x.date.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric' })}</div><div class="moon">${x.moon.glyph}</div><div style="color:#ffd60a">${stars(x.score)}</div><div class="sub">${x.moonFreeHours.toFixed(1)} h${x.milkyWay ? ' · MW' : ''}</div></div>`).join('')}</div>
    <p class="note">Ratings use Moon-free dark hours — check cloud and dust in Weather. MW = Milky Way core above 10° while dark (best March–September).</p>
    <div class="btns"><button class="btn" data-a="wp">⚑ Save this spot as a stargazing site</button></div>`, {
    wp: () => addWaypoint(p[0], p[1], state.ground, 'Stargazing spot'),
    ...tintHandlers(starsSheet),
  });
  $('redM').onchange = (e) => setRedMode(e.target.checked);
}

/* ---------- Fuel log ---------- */
async function fuelLogSheet() {
  const log = (await store.get('kv', 'fuellog')) || [];
  const st = fuelStats(log);
  const last = [...log].sort((a, b) => b.odo - a.odo)[0];
  const odoGuess = last ? Math.round(last.odo + (S.odometer - (last.gpsOdo ?? S.odometer)) / 1000) : '';
  const est = rangeFrom(S.tankL, st.avgL100);
  const legOf = (x) => st.legs.find((l) => l.to.id === x.id);
  openSheet('Fuel log', `
    <div class="grid stats">
      <div class="cell"><label>Average</label><b>${st.avgL100 ? st.avgL100.toFixed(1) + ' L/100km' : '—'}</b></div>
      <div class="cell"><label>Last tank</label><b>${st.lastL100 ? st.lastL100.toFixed(1) + ' L/100km' : '—'}</b></div>
      <div class="cell"><label>Cost per km</label><b>${st.costPerKm ? money(st.costPerKm) : '—'}</b></div>
      <div class="cell"><label>Price / litre</label><b>${st.pricePerLitre ? money(st.pricePerLitre) : '—'}</b></div>
      <div class="cell"><label>Total fuel</label><b>${Math.round(st.litres)} L</b></div>
      <div class="cell"><label>Total spend</label><b>${money(st.spend, 0)}</b></div>
    </div>
    <div class="field"><label>Tank size in litres (for the range estimate)</label><input type="number" id="fTank" inputmode="decimal" placeholder="main + sub tank" value="${S.tankL || ''}"></div>
    ${est ? `<p class="note">Measured range on a full tank: <b>${est} km</b>. <button class="btn" data-a="userange">Use it for the range rings</button></p>` : ''}
    <h3>Add a fill-up</h3>
    <div class="grid2">
      <div class="field"><label>Odometer (km)</label><input type="number" id="fOdo" inputmode="numeric" value="${odoGuess}"></div>
      <div class="field"><label>Litres</label><input type="number" id="fL" inputmode="decimal"></div>
      <div class="field"><label>Total paid${cur() ? ` (${cur()})` : ''}</label><input type="number" id="fP" inputmode="decimal"></div>
      <div class="field"><label>Note</label><input type="text" id="fN" placeholder="station, 91/95…"></div>
    </div>
    <label class="toggle"><span>Filled to the top (needed to measure consumption)</span><input type="checkbox" id="fFull" checked></label>
    <div class="btns"><button class="primary" data-a="add">⛽ Save fill-up</button><button class="btn" data-a="back">Fuel range</button></div>
    <h3>History</h3>
    ${log.length ? [...log].sort((a, b) => b.t - a.t).map((x) => `<div class="row"><div class="grow"><div class="title">${new Date(x.t).toLocaleDateString()} · ${x.litres} L${x.price ? ` · ${(+x.price).toFixed(2)} ${x.cur || 'SAR'}` : ''}${x.full ? '' : ' · partial'}</div><div class="sub">${x.odo} km${x.note ? ' · ' + esc(x.note) : ''}${legOf(x) ? ` · ${legOf(x).l100.toFixed(1)} L/100km` : ''}</div></div><button class="btn" data-a="del" data-id="${x.id}">✕</button></div>`).join('') : '<div class="empty">No fill-ups yet. Add one each time you refuel — after two full tanks you get your real consumption.</div>'}`, {
    add: async () => {
      const odo = +$('fOdo').value, litres = +$('fL').value;
      if (!odo || !litres) return toast('Enter the odometer and litres');
      const e = { id: store.uid(), t: Date.now(), odo, litres, price: +$('fP').value || 0, cur: cur() || undefined, full: $('fFull').checked, note: $('fN').value.trim(), lon: state.fix?.lon, lat: state.fix?.lat, gpsOdo: S.odometer };
      log.push(e); await store.put('kv', log, 'fuellog');
      act.log('data', 'fuel fill-up saved', { odo, litres, full: e.full });
      if (e.full) setS('fuelSince', S.odometer);
      refreshFuelRing(); toast('Fill-up saved'); fuelLogSheet();
    },
    del: async (id) => { const i = log.findIndex((x) => x.id === id); if (i >= 0 && (await confirmBox('Delete this fill-up?'))) { log.splice(i, 1); await store.put('kv', log, 'fuellog'); } fuelLogSheet(); },
    userange: () => { setS('fuelRange', est); refreshFuelRing(); toast(`Fuel range set to ${est} km`); fuelLogSheet(); },
    back: fuelSheet,
  });
  $('fTank').onchange = (e) => { setS('tankL', +e.target.value || 0); fuelLogSheet(); };
}

/* ---------- Trip-prep checklist ---------- */
async function checklistSheet() {
  let list = (await store.get('kv', 'checklist')) || defaultChecklist();
  const save = () => store.put('kv', list, 'checklist');
  // Items Rimal can check by itself.
  const auto = {
    'Navigation (Rimal)-0': Object.values(state.maps).some((m) => m.kind === 'vector') || state.areas.length > 0,
    'Navigation (Rimal)-2': !!state.weather && Date.now() - state.weather.at < 24 * 3600e3,
    'Navigation (Rimal)-3': !!state.fix && !S.demoGps && state.fix.acc <= 30,
  };
  for (const it of list) if (auto[it.id]) it.done = true;
  const done = list.filter((x) => x.done).length;
  const groups = [...new Set(list.map((x) => x.group))];
  const people = S.tripPeople || 2, days = S.tripDays || 2;
  const maxT = state.weather?.data?.daily ? Math.round(Math.max(...state.weather.data.daily.temperature_2m_max)) : null;
  const perDay = maxT != null && maxT >= 40 ? 8 : 5;
  openSheet('Trip checklist', `
    <div class="bar"><div style="width:${Math.round((done / list.length) * 100)}%"></div></div>
    <p class="note">${done} of ${list.length} ready${auto['Navigation (Rimal)-0'] ? '' : ' · <b>no offline map installed yet</b>'}</p>
    <div class="grid2"><div class="field"><label>People</label><input type="number" id="cP" value="${people}" inputmode="numeric"></div><div class="field"><label>Days</label><input type="number" id="cD" value="${days}" inputmode="numeric"></div></div>
    <p class="note">Water to carry: <b>${people * perDay * (days + 1)} L</b> (${perDay} L per person per day + a spare day${maxT != null ? ` · forecast max ${maxT}°C` : ''}).</p>
    ${groups.map((g) => `<h3>${esc(g)}</h3>${list.filter((x) => x.group === g).map((x) => `<label class="toggle check"><span>${esc(x.text)}${auto[x.id] ? ' <small>(checked by Rimal)</small>' : ''}</span><input type="checkbox" data-ck="${esc(x.id)}" ${x.done ? 'checked' : ''}></label>`).join('')}`).join('')}
    <div class="btns" style="margin-top:12px"><button class="btn" data-a="addi">+ Add item</button><button class="btn" data-a="reset">Untick all (new trip)</button><button class="btn" data-a="defaults">Restore default list</button></div>`, {
    addi: async () => { const t = await prompt('Add checklist item', 'Item', ''); if (t) { list.push({ id: 'my-' + store.uid(), group: 'My items', text: t, done: false }); await save(); } checklistSheet(); },
    reset: async () => { list.forEach((x) => (x.done = false)); await save(); checklistSheet(); },
    defaults: async () => { if (await confirmBox('Replace the list with the default items?')) { list = defaultChecklist(); await save(); } checklistSheet(); },
  });
  $('sheetBody').querySelectorAll('[data-ck]').forEach((el) => (el.onchange = () => { const it = list.find((x) => x.id === el.dataset.ck); it.done = el.checked; save(); }));
  $('cP').onchange = (e) => { setS('tripPeople', Math.max(1, +e.target.value || 1)); checklistSheet(); };
  $('cD').onchange = (e) => { setS('tripDays', Math.max(1, +e.target.value || 1)); checklistSheet(); };
}

/* ---------- v4: voice guidance ---------- */
const CARD_WORDS = { N: 'north', NNE: 'north north-east', NE: 'north-east', ENE: 'east north-east', E: 'east', ESE: 'east south-east', SE: 'south-east', SSE: 'south south-east', S: 'south', SSW: 'south south-west', SW: 'south-west', WSW: 'west south-west', W: 'west', WNW: 'west north-west', NW: 'north-west', NNW: 'north north-west' };
function spokenDist(m) {
  if (S.units === 'imperial') { const mi = m / 1609.34; return mi >= 1 ? `${mi >= 10 ? Math.round(mi) : mi.toFixed(1)} miles` : `${Math.round(m * 3.28084 / 50) * 50} feet`; }
  return m >= 1000 ? `${m >= 10000 ? Math.round(m / 1000) : (m / 1000).toFixed(1)} kilometres` : `${Math.max(10, Math.round(m / 10) * 10)} metres`;
}
let lastSaid = '', lastSaidAt = 0;
function say(text, force = false) {
  if (!S.voice && !force) return;
  const t = String(text).replace(/[·•]/g, ',').replace(/[^\p{L}\p{N}\s,.'°%:-]/gu, ' ').replace(/\s+/g, ' ').trim();
  if (!t || (t === lastSaid && Date.now() - lastSaidAt < 20000)) return;
  lastSaid = t; lastSaidAt = Date.now();
  act.log('nav', `voice: ${t}`);
  native.speak(t, 'en', S.voiceRate || 1);
}
const CALLOUTS = [20000, 10000, 5000, 2000, 1000, 500, 200, 100];
function voiceNav(n, dist, brg) {
  if (!S.voice || n.arrived || n.kind === 'road') return;
  n.said ||= new Set();
  const step = CALLOUTS.find((c) => dist <= c && dist > c * 0.6 && !n.said.has(c));
  if (step) { n.said.add(step); CALLOUTS.filter((c) => c > step).forEach((c) => n.said.add(c)); say(`${spokenDist(dist)} to ${n.name.replace(/^(Route|Follow|TrackBack): /, '')}, heading ${CARD_WORDS[cardinal(brg)] || ''}`); }
}

/* ---------- v4: tap the map to hide / show the buttons ---------- */
let chromeHintShown = false;
function toggleChrome(force) {
  const hide = force ?? !document.body.classList.contains('hidechrome');
  document.body.classList.toggle('hidechrome', hide);
  act.log('tap', hide ? 'buttons hidden (map tap)' : 'buttons shown (map tap)');
  map.resize();
  let h = $('chromeHint');
  if (hide && !chromeHintShown) {
    chromeHintShown = true;
    if (!h) { h = document.createElement('div'); h.id = 'chromeHint'; $('app').appendChild(h); }
    h.textContent = 'Tap the map to show the buttons'; h.hidden = false; setTimeout(() => { h.hidden = true; }, 3000);
  } else if (h) h.hidden = true;
}

/* ---------- v4: phone "More" menu ---------- */
function moreSheet() {
  openSheet('More', `
    <div class="seg modeseg" role="tablist" aria-label="Mode">
      <button data-a="drive" class="${S.activity !== 'hike' ? 'on' : ''}">🚙 Driving</button>
      <button data-a="hike" class="${S.activity === 'hike' ? 'on' : ''}">🥾 Hiking</button>
    </div>
    <div class="toolgrid">
    <button data-a="back"><i>↶</i>TrackBack</button>
    <button data-a="trips"><i>🗺</i>Trips &amp; tracks</button>
    <button data-a="search"><i>⌕</i>Search &amp; places</button>
    <button data-a="maps"><i>🛰</i>Maps &amp; layers</button>
    <button data-a="wx"><i>🌡</i>Weather</button>
    <button data-a="qibla"><i>🕋</i>Qibla</button>
    <button data-a="sos" class="sos"><i>SOS</i>Emergency</button>
    <button data-a="tools"><i>⚙</i>Settings &amp; tools</button>
  </div>`, {
    back: trackBackSheet, trips: () => tripsSheet(), search: () => searchSheet(), maps: () => mapsSheet(), sos: sosSheet, wx: weatherSheet, tools: toolsSheet, qibla: qiblaSheet,
    drive: () => { if (S.activity === 'hike') setActivity('drive'); moreSheet(); },
    hike: () => { if (S.activity !== 'hike') setActivity('hike'); moreSheet(); },
  });
}

/* ---------- v4: in-app updates of the app itself ---------- */
const APP_RELEASE = () => `https://api.github.com/repos/${S.updateRepo}/releases/tags/app-latest`;
const ASSET = (name) => `https://github.com/${S.updateRepo}/releases/download/app-latest/${name}`;
// The Google Play copy is updated by the Play Store; Google does not allow Play apps to install updates themselves.
const PLAY_BUILD = import.meta.env.VITE_PLAY === '1';
/** "What's new" and "What's removed" lists from the release page text. */
function parseReleaseNotes(body) {
  const out = { new: [], removed: [] }; let cur = null;
  for (const line of String(body).split(/\r?\n/)) {
    const t = line.trim();
    if (/^##\s*what.s new/i.test(t)) { cur = 'new'; continue; }
    if (/^##\s*what.s removed/i.test(t)) { cur = 'removed'; continue; }
    if (/^#/.test(t) || (/^\S/.test(t) && !t.startsWith('-'))) { if (t) cur = null; continue; }
    if (cur && t.startsWith('- ')) out[cur].push(t.slice(2));
  }
  return out;
}
function notesHtml(n) {
  if (!n || (!n.new.length && !n.removed.length)) return '';
  const li = (a) => `<ul class="notes">${a.map((x) => `<li>${esc(x)}</li>`).join('')}</ul>`;
  return `<h4>What's new</h4>${li(n.new.length ? n.new : ['No changes you would notice.'])}<h4>What's removed</h4>${li(n.removed.length ? n.removed : ['Nothing was removed.'])}`;
}
async function checkAppUpdate(manual = false) {
  if (PLAY_BUILD || !S.updateRepo) return null;
  if (remote.isOff('appUpdate')) { if (manual) toast(remote.reason('appUpdate'), 7000); return null; }
  const info = await native.appInfo();
  if (!info && !manual) return null; // browser / iPad: nothing to install
  let rel;
  try { rel = await tiles.netJSON(APP_RELEASE(), 20000); } catch (e) { if (manual) toast(`Could not check for a new app version (${e.message})`); return null; }
  const body = rel?.body || '';
  const code = +(body.match(/versionCode:\s*(\d+)/)?.[1] || 0);
  const cert = body.match(/cert:\s*([0-9a-f]{64})/i)?.[1]?.toLowerCase();
  const name = (rel?.name || '').replace(/^Rimal app\s*/, '');
  const apk = (rel?.assets || []).find((a) => a.name.endsWith('.apk'));
  const res = { notes: parseReleaseNotes(body), name, code, cert, size: apk?.size, installed: info, newer: !!(info && code > (info.versionCode || 0)), sameKey: !cert || !info?.certSha256 || cert === info.certSha256 };
  state.appUpdate = res;
  act.log('update', `app version check: installed ${info?.versionName || '?'} (${info?.versionCode || '?'}), latest ${name} (${code})`, { sameKey: res.sameKey });
  if (res.newer && !manual && S.appUpdateDismissed !== code) showAppUpdateBanner(res);
  return res;
}
function showAppUpdateBanner(res) {
  $('appUpdTxt').textContent = `New Rimal version ${res.name} is ready`;
  $('appUpd').hidden = false;
  $('appUpdGo').onclick = () => { $('appUpd').hidden = true; appUpdateSheet(); };
  $('appUpdX').onclick = () => { $('appUpd').hidden = true; setS('appUpdateDismissed', res.code); };
}
async function appUpdateSheet() {
  if (PLAY_BUILD) return openSheet('App update', '<p class="note">This copy of Rimal was installed from Google Play, so the Play Store keeps it up to date. To update now, open Rimal in the Play Store and tap <b>Update</b>.</p>');
  openSheet('App update', '<p class="note">Checking…</p>');
  const r = await checkAppUpdate(true);
  const inst = r?.installed;
  if (!inst) return openSheet('App update', `<p class="note">In-app updates work in the Android app. Latest version: <b>${esc(r?.name || '?')}</b>.</p>${notesHtml(r?.notes)}<div class="btns"><a class="btn btnlink" href="${ASSET('Rimal-OffRoad.apk')}">Download the APK</a></div>`);
  openSheet('App update', `
    <div class="grid stats"><div class="cell"><label>Installed</label><b>${esc(inst.versionName || '?')}</b></div><div class="cell"><label>Latest</label><b>${esc(r.name || '?')}</b></div><div class="cell"><label>Download</label><b>${r.size ? gb(r.size) : '—'}</b></div></div>
    ${r.newer ? '' : '<p class="note">You have the latest version.</p>'}
    ${notesHtml(r.notes)}
    ${r.newer && !r.sameKey ? '<p class="warnbox">This version is signed with the new permanent key, so Android will not install it over your current copy. Do this once: <b>Settings &amp; tools → Backup</b>, then uninstall Rimal, install the new version and restore the backup. Keep your USB map files to import again. Every update after that installs straight over the top.</p>' : ''}
    ${r.newer ? '<p class="note">Rimal downloads the new version and hands it to Android’s installer. Your trips, waypoints, settings and maps are kept. The first time, Android asks you to allow Rimal to install apps — allow it, come back and tap Update again.</p>' : ''}
    <div class="progress" id="auProg" hidden><div></div></div><p id="auTxt" class="note"></p>
    <div class="btns">${r.newer ? '<button class="primary" data-a="go">⬇ Update now</button>' : ''}<button class="btn" data-a="re">Check again</button></div>`, {
    go: () => installAppUpdate(r),
    re: appUpdateSheet,
  });
}
async function installAppUpdate(r) {
  const bar = $('auProg'), txt = $('auTxt');
  try {
    bar.hidden = false; act.log('update', `downloading app ${r.name}`);
    const path = await native.download(ASSET('Rimal-OffRoad.apk'), 'Rimal-update.apk', (p, b) => { bar.firstChild.style.width = `${Math.round(p * 100)}%`; txt.textContent = `Downloading ${gb(b)}${r.size ? ' of ' + gb(r.size) : ''}…`; });
    txt.textContent = 'Opening Android’s installer…';
    const res = await native.installApk(path);
    if (res?.needsPermission) txt.innerHTML = '<b>Allow “Install unknown apps” for Rimal</b> in the screen that just opened, then come back and tap Update now again.';
    else txt.textContent = 'Follow Android’s installer. Rimal restarts on the new version.';
  } catch (e) { txt.textContent = `Update failed: ${e.message}`; act.log('error', `app update failed: ${e.message}`); }
}

/* ---------- v4: user manual (PDF, always the latest) ---------- */
async function openManual() {
  const url = ASSET('Rimal-User-Manual.pdf');
  if (!native.isNative) { window.open(url, '_blank'); return; }
  toast('Opening the manual…');
  try {
    const path = await native.download(url, 'Rimal-User-Manual.pdf');
    await native.openFile(path, 'application/pdf');
  } catch (e) {
    try { const { Filesystem, Directory } = await import('@capacitor/filesystem'); const { uri } = await Filesystem.getUri({ path: 'Rimal-User-Manual.pdf', directory: Directory.Cache }); await Filesystem.stat({ path: 'Rimal-User-Manual.pdf', directory: Directory.Cache }); await native.openFile(uri); }
    catch { toast(`Could not open the manual (${e.message}). It needs internet the first time.`, 6000); }
  }
}

/* ---------- v4: vehicle service checklist ---------- */
const SERVICE_DEFAULTS = [
  ['Engine oil & filter', 10000, 6, 'Every 5,000 km if you do a lot of sand driving'],
  ['Air filter', 10000, 12, 'Check after every dusty trip'],
  ['Cabin (AC) filter', 20000, 12, ''],
  ['Fuel filter', 40000, 24, ''],
  ['Tyre rotation', 10000, 6, 'Include the spare'],
  ['Wheel alignment & balance', 20000, 12, 'Also after hard hits'],
  ['Brake pads & discs check', 10000, 6, ''],
  ['Brake fluid', 40000, 24, ''],
  ['Coolant', 80000, 48, ''],
  ['Automatic transmission fluid', 60000, 48, ''],
  ['Transfer case oil', 40000, 24, ''],
  ['Front & rear differential oil', 40000, 24, ''],
  ['Grease propeller shafts', 10000, 6, ''],
  ['Spark plugs', 100000, 72, ''],
  ['Drive belts check', 40000, 24, ''],
  ['Battery check', 0, 12, 'Heat kills batteries in hot climates'],
  ['Wiper blades', 0, 12, ''],
  ['AC service', 0, 24, ''],
].map(([name, km, months, note], i) => ({ id: 'svc' + i, name, km, months, note, lastKm: null, lastDate: null }));
async function serviceSheet() {
  const scroller = () => [$('sheetBody'), document.querySelector('.sheetBox')];
  const keep = !$('sheet').hidden && $('sheetTitle').textContent === 'Service checklist' ? scroller().map((e) => e?.scrollTop || 0) : null;
  const d = (await store.get('kv', 'service')) || { odo: null, odoGps: null, items: SERVICE_DEFAULTS };
  const save = () => store.put('kv', d, 'service');
  const odoNow = d.odo != null ? Math.round(d.odo + (S.odometer - (d.odoGps ?? S.odometer)) / 1000) : null;
  const MONTH = 30.44 * 86400e3;
  const status = (it) => {
    if (it.lastKm == null && !it.lastDate) return { cls: '', txt: 'not recorded yet', score: 1.5 };
    const kmLeft = it.km && it.lastKm != null && odoNow != null ? it.lastKm + it.km - odoNow : Infinity;
    const msLeft = it.months && it.lastDate ? it.lastDate + it.months * MONTH - Date.now() : Infinity;
    const parts = [];
    if (kmLeft !== Infinity) parts.push(kmLeft >= 0 ? `${kmLeft.toLocaleString()} km left` : `${(-kmLeft).toLocaleString()} km overdue`);
    if (msLeft !== Infinity) parts.push(msLeft >= 0 ? `${Math.round(msLeft / MONTH * 10) / 10} months left` : `${Math.round(-msLeft / MONTH * 10) / 10} months overdue`);
    const over = kmLeft < 0 || msLeft < 0, soon = kmLeft < Math.max(1000, it.km * 0.1) || msLeft < MONTH;
    return { cls: over ? 'over' : soon ? 'soon' : 'ok', txt: parts.join(' · ') || 'done', score: over ? 0 : soon ? 1 : 2 };
  };
  const mine = (S.serviceOrder || 'mine') === 'mine';
  const items = mine ? d.items : [...d.items].sort((a, b) => status(a).score - status(b).score);
  const due = items.filter((it) => ['over', 'soon'].includes(status(it).cls)).length;
  openSheet('Service checklist', `
    <div class="grid2"><div class="field"><label>Car odometer now (km)</label><input type="number" id="svOdo" inputmode="numeric" value="${odoNow ?? ''}" placeholder="read it from the dashboard"></div>
    <div class="field"><label>&nbsp;</label><button class="btn" data-a="odo">Save odometer</button></div></div>
    <p class="note">${odoNow != null ? `Rimal adds the distance you drive with it, so this stays roughly right — correct it from the dashboard now and then.` : 'Enter the odometer once; Rimal keeps it up to date from your drives.'} ${due ? `<b style="color:#ffb020">${due} item${due > 1 ? 's' : ''} due.</b>` : ''} Intervals are typical for a 4×4 — set them from your service book.</p>
    <div class="field"><label>Order</label><div class="seg"><button data-a="ord" data-id="mine" class="${mine ? 'on' : ''}">My order</button><button data-a="ord" data-id="urgent" class="${mine ? '' : 'on'}">Most urgent first</button></div></div>
    ${items.map((it, idx) => { const s = status(it); return `<div class="row svc ${s.cls}">${mine ? `<div class="mv"><button class="btn sm" data-a="up" data-id="${it.id}" ${idx === 0 ? 'disabled' : ''} aria-label="Move up">▲</button><button class="btn sm" data-a="down" data-id="${it.id}" ${idx === items.length - 1 ? 'disabled' : ''} aria-label="Move down">▼</button></div>` : ''}<div class="grow"><div class="title">${esc(it.name)}</div><div class="sub">${s.txt} · every ${[it.km ? it.km.toLocaleString() + ' km' : '', it.months ? it.months + ' months' : ''].filter(Boolean).join(' or ')}${it.lastDate ? ` · last ${new Date(it.lastDate).toLocaleDateString()}${it.lastKm != null ? ' at ' + it.lastKm.toLocaleString() + ' km' : ''}` : ''}${it.note ? ' · ' + esc(it.note) : ''}</div></div><button class="btn sm" data-a="done" data-id="${it.id}">✓ Done</button><button class="btn sm" data-a="edit" data-id="${it.id}">✎</button></div>`; }).join('')}
    <div class="btns" style="margin-top:12px"><button class="btn" data-a="add">+ Add item</button></div>`, {
    ord: (v) => { setS('serviceOrder', v); serviceSheet(); },
    up: async (id) => { const i = d.items.findIndex((x) => x.id === id); if (i > 0) { [d.items[i - 1], d.items[i]] = [d.items[i], d.items[i - 1]]; await save(); } serviceSheet(); },
    down: async (id) => { const i = d.items.findIndex((x) => x.id === id); if (i >= 0 && i < d.items.length - 1) { [d.items[i + 1], d.items[i]] = [d.items[i], d.items[i + 1]]; await save(); } serviceSheet(); },
    odo: async () => { const v = +$('svOdo').value; if (!v) return toast('Enter the odometer reading'); d.odo = v; d.odoGps = S.odometer; await save(); toast('Odometer saved'); serviceSheet(); },
    done: async (id) => { const it = d.items.find((x) => x.id === id); it.lastDate = Date.now(); it.lastKm = odoNow; await save(); act.log('data', `service done: ${it.name}`, { km: odoNow }); toast(`${it.name} — recorded${odoNow == null ? ' (enter the odometer to track km too)' : ''}`); serviceSheet(); },
    edit: async (id) => {
      const it = d.items.find((x) => x.id === id);
      const km = await prompt(it.name, 'Interval in km (0 = by time only)', String(it.km || 0)); if (km == null) return serviceSheet();
      const mo = await prompt(it.name, 'Interval in months (0 = by km only)', String(it.months || 0)); if (mo == null) return serviceSheet();
      const last = await prompt(it.name, 'Last done at odometer km (leave empty if unknown)', it.lastKm != null ? String(it.lastKm) : '');
      it.km = +km || 0; it.months = +mo || 0; if (last != null && last !== '') { it.lastKm = +last; it.lastDate ||= Date.now(); }
      await save(); serviceSheet();
    },
    add: async () => { const t = await prompt('Add service item', 'Name', ''); if (t) { d.items.push({ id: 'my' + store.uid(), name: t, km: 10000, months: 12, note: '', lastKm: null, lastDate: null }); await save(); } serviceSheet(); },
  });
  if (keep) scroller().forEach((e, k) => { if (e) e.scrollTop = keep[k]; });
}

/* ---------- Field-test report ---------- */
function reportSheet() {
  openSheet('Test report', `
    <p class="note">Use this after a test drive or when something goes wrong. It saves one file with the device details, GPS quality, sensors, maps, speed and recent errors — no trips or personal data beyond your current position.</p>
    <div class="field"><label>What happened? (optional)</label><textarea id="rNote" placeholder="e.g. map went blank after 20 min near Al Thumamah; GPS jumped; screen froze when…"></textarea></div>
    <div class="btns"><button class="primary" data-a="make">🧪 Create report</button></div>
    <pre id="rSum" class="note" style="white-space:pre-wrap"></pre>`, {
    make: async () => {
      $('rSum').textContent = 'Collecting (3 s)…';
      const r = await buildReport({ state, S, map, tiles, attitude, native }, $('rNote').value);
      const name = `rimal-report-${new Date().toISOString().slice(0, 16).replace(/[:T]/g, '-')}.json`;
      const where = await native.saveText(name, JSON.stringify(r, null, 1));
      $('rSum').textContent = reportSummary(r) + `\n\nSaved: ${where || name}`;
      toast(where ? `Report saved to ${where}` : 'Report downloaded', 6000);
    },
  });
}

/* ---------- Settings ---------- */
function refreshMeMarker() { if (!meMarker) return; const el = meMarker.getElement(); [el.innerHTML, el.className] = markerFor(S); }
function iconPicker(label, p, list, draw, cur, color) {
  return `<div class="field"><label>${label}</label><div class="vpick" id="${p}Pick">${list.map(([k, n]) => `<button data-v="${k}" class="${cur === k ? 'on' : ''}" aria-label="${n}"><span>${draw(k)}</span><small>${n}</small></button>`).join('')}</div>
    <div class="seg tcolors" id="${p}Color" style="margin-top:8px">${COLORS.map((c) => `<button data-c="${c}" class="${c === color ? 'on' : ''}" aria-label="colour ${c}" style="color:${c}">●</button>`).join('')}<input type="color" id="${p}ColorAny" title="Any colour" value="${/^#[0-9a-f]{6}$/i.test(color || '') ? color : '#ffffff'}"></div></div>`;
}
function bindIconPicker(p, typeKey, colorKey, draw) {
  const pick = $(p + 'Pick'), col = $(p + 'Color'); if (!pick) return;
  const apply = (type, color) => {
    if (type) setS(typeKey, type);
    if (color) { setS(colorKey, color); pick.querySelectorAll('button').forEach((b) => (b.querySelector('span').innerHTML = draw(b.dataset.v, color))); }
    pick.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.v === S[typeKey]));
    col.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.c === S[colorKey]));
    refreshMeMarker();
  };
  pick.onclick = (e) => { const b = e.target.closest('button'); if (b) apply(b.dataset.v); };
  col.onclick = (e) => { const b = e.target.closest('button'); if (b) apply(null, b.dataset.c); };
  $(p + 'ColorAny').oninput = (e) => apply(null, e.target.value);
}
function settingsSheet() {
  openSheet('Settings', `
    <div class="field"><label>Units</label>${segHtml('units', [['metric', 'Metric (km, m)'], ['imperial', 'Imperial (mi, ft)']])}</div>
    <div class="field"><label>Coordinate format</label>${segHtml('coordFormat', [['dd', 'Decimal'], ['ddm', 'Deg Min'], ['dms', 'DMS'], ['utm', 'UTM']])}</div>
    <div class="field"><label>Track focus zoom (🔍 on the navigation bar)</label>${segHtml('focusZoom', [[16, '16'], [17, '17'], [18, '18'], [19, '19'], [20, '20']])}</div>
    <div class="field"><label>Off-track alarm distance</label>${segHtml('offRouteAlert', [[50, '50 m'], [100, '100 m'], [200, '200 m'], [500, '500 m']])}</div>
    <div class="field"><label>Arrival radius</label>${segHtml('arrivalRadius', [[25, '25 m'], [50, '50 m'], [100, '100 m'], [250, '250 m']])}</div>
    <div class="field"><label>Speed alert</label>${segHtml('speedAlert', [[0, 'Off'], [60, '60'], [80, '80'], [100, '100'], [120, '120'], [140, '140 km/h']])}</div>
    <div class="field"><label>Track detail (point spacing)</label>${segHtml('minPointDist', [[3, 'High · 3 m'], [8, 'Normal · 8 m'], [20, 'Low · 20 m']])}</div>
    ${iconPicker('Your vehicle on the map (driving)', 'v', VEHICLES, (t) => vehicleSVG(t, S.vehicleColor), S.vehicleIcon || 'cruiser', S.vehicleColor)}
    ${iconPicker('You on the map (hiking mode)', 'h', HIKERS, (t) => hikerSVG(t, S.hikeColor), S.hikeIcon || 'man', S.hikeColor || '#e8742a')}
    <label class="toggle"><span><b>Night-vision screen</b> (quick switch: ☾ button on the map)</span><input type="checkbox" id="sTintOn" ${S.redMode ? 'checked' : ''}></label>
    ${tintControls()}
    <label class="toggle"><span><b>Lite mode</b> — faster on car screens (fewer labels, no contours or 3D, lower drawing resolution)</span><input type="checkbox" id="sLite" ${S.lite ? 'checked' : ''}></label>
    <label class="toggle"><span><b>Voice guidance</b> — distances, arrival and warnings spoken aloud</span><input type="checkbox" id="sVoice" ${S.voice ? 'checked' : ''}></label>
    <div class="btns" style="margin:4px 0 10px"><button class="btn sm" data-a="vtest">🔊 Test voice</button></div>
    <h3>GPS accuracy</h3>
    <label class="toggle"><span><b>Snap to roads</b> — on streets, keep your position and track on the road</span><input type="checkbox" id="sSnap" ${S.roadSnap !== false ? 'checked' : ''}></label>
    <label class="toggle"><span><b>Learn and correct GPS error</b> — measured on roads, also used off-road</span><input type="checkbox" id="sLearn" ${S.gpsLearn !== false ? 'checked' : ''}></label>
    <label class="toggle"><span>Also snap to desert tracks and paths</span><input type="checkbox" id="sSnapT" ${S.snapTracks ? 'checked' : ''}></label>
    <p class="note">${gpsCorrectionText()}</p>
    <label class="toggle"><span><b>USB GPS receiver</b> — use a plug-in GPS (e.g. VK-162) instead of the built-in one</span><input type="checkbox" id="sUsb" ${S.usbGps ? 'checked' : ''}></label>
    <p class="note" id="usbState">${usbGpsText()}</p>
    <label class="toggle"><span><b>Pitch &amp; roll gauges</b> on the map</span><input type="checkbox" id="sTilt" ${S.showTilt ? 'checked' : ''}></label>
    <label class="toggle"><span>Highlight desert tracks from the map (orange dashes)</span><input type="checkbox" id="sTracks" ${S.highlightTracks ? 'checked' : ''}></label>
    <label class="toggle"><span>Heat warning (45 °C and above, from the saved forecast)</span><input type="checkbox" id="sHeat" ${S.heatWarn ? 'checked' : ''}></label>
    <label class="toggle"><span>Activity recorder (for finding bugs — stays on this unit)</span><input type="checkbox" id="sAct" ${S.activityLog !== false ? 'checked' : ''}></label>
    <label class="toggle"><span>Auto-record a trip when the car starts moving</span><input type="checkbox" id="sAuto" ${S.autoRecord ? 'checked' : ''}></label>
    <label class="toggle"><span>Demo GPS (simulated drive — for trying the app indoors)</span><input type="checkbox" id="sDemo" ${S.demoGps ? 'checked' : ''}></label>
    <p class="note">Tip: tap any data box on the left to choose what it shows.</p>
    <p class="note" style="margin-top:16px">Map data © OpenStreetMap contributors · Imagery: ${tiles.satSource().attribution.replace(/<[^>]+>/g, '')} · Terrain: Mapzen/AWS · Weather: Open-Meteo.com. Full credits and licences in About.</p>`, {
    ...tintHandlers(settingsSheet),
    vtest: () => say('In 2 kilometres, Elephant Rock, heading north-east', true),
    set: (id) => {
      const [k, v] = id.split(':'); setS(k, isNaN(+v) ? v : +v); updateDash(); settingsSheet();
    },
  });
  bindIconPicker('v', 'vehicleIcon', 'vehicleColor', vehicleSVG);
  bindIconPicker('h', 'hikeIcon', 'hikeColor', hikerSVG);
  $('sAuto').onchange = (e) => setS('autoRecord', e.target.checked);
  $('sTilt').onchange = (e) => { setS('showTilt', e.target.checked); $('tilt').hidden = !S.showTilt; };
  $('sTintOn').onchange = (e) => setRedMode(e.target.checked);
  $('sVoice').onchange = (e) => { setS('voice', e.target.checked); if (e.target.checked) say('Voice guidance on', true); };
  $('sSnap').onchange = (e) => setS('roadSnap', e.target.checked);
  $('sLearn').onchange = (e) => setS('gpsLearn', e.target.checked);
  $('sUsb').onchange = async (e) => { setS('usbGps', e.target.checked); if (e.target.checked) await startUsbGps(); else { await native.usbGpsStop(); state.usbGps = null; } if ($('usbState')) $('usbState').textContent = usbGpsText(); };
  $('sSnapT').onchange = (e) => { setS('snapTracks', e.target.checked); matcher.reset(); };
  $('sTracks').onchange = (e) => setS('highlightTracks', e.target.checked, true);
  $('sHeat').onchange = (e) => setS('heatWarn', e.target.checked);
  $('sAct').onchange = (e) => { setS('activityLog', e.target.checked); act.setEnabled(e.target.checked); };
  $('sLite').onchange = (e) => { setS('lite', e.target.checked); if (e.target.checked) { setS('contours', false); setS('hillshade', false); setS('terrain3d', false); } toast('Restarting map…'); setTimeout(() => location.reload(), 600); };
  $('sDemo').onchange = (e) => { setS('demoGps', e.target.checked); gps.start(S.demoGps); toast(S.demoGps ? 'Demo GPS on' : 'Using real GPS'); };
}

function setS(k, v, restyle = false) {
  if (!['lastView', 'odometer', 'lastUpdateCheck', 'checklist'].includes(k)) act.log('data', `setting ${k} = ${typeof v === 'object' ? JSON.stringify(v)?.slice(0, 80) : k.toLowerCase().includes('token') ? '***' : v}`);
  S[k] = v; store.saveSetting(k, v);
  document.body.classList.toggle('night', !!S.night);
  if (restyle) applyStyle();
}

/* =========================================================
   Helpers + boot
   ========================================================= */
function pickFile(accept, cb, multiple) {
  const inp = $('fileInput');
  // Android's picker greys out unknown extensions like .pmtiles, so allow any file there.
  inp.value = ''; inp.accept = native.isNative ? '*/*' : accept; inp.multiple = !!multiple;
  inp.onchange = () => cb([...inp.files]);
  inp.click();
}
function bbox(coords) {
  let a = [Infinity, Infinity], b = [-Infinity, -Infinity];
  for (const c of coords) { a = [Math.min(a[0], c[0]), Math.min(a[1], c[1])]; b = [Math.max(b[0], c[0]), Math.max(b[1], c[1])]; }
  return [a, b];
}
function unfollow() { state.follow = false; $('bFollow').classList.remove('on'); }

function checkEngine() {
  const gl = document.createElement('canvas').getContext('webgl2');
  const m = navigator.userAgent.match(/Chrome\/(\d+)/);
  const ver = m ? +m[1] : 999;
  if (gl && ver >= 100 && typeof structuredClone === 'function' && typeof OffscreenCanvas === 'function') return true;
  $('noMap').hidden = false;
  $('noMap').innerHTML = `<h2>Web engine too old</h2><p>This head unit's Android System WebView (version ${m ? m[1] : '?'}) can't draw the map. Update <b>Android System WebView</b> or <b>Chrome</b> to version 100 or newer, then reopen Rimal. GPS, tracking and navigation may still work.</p>`;
  return false;
}

const withTimeout = (p, ms, label, fallback) => Promise.race([p, new Promise((r) => setTimeout(() => { console.warn(`${label} took over ${ms / 1000}s — continuing without it`); r(fallback); }, ms))]);

const marks = { start: Math.round(performance.now()) };
window.__rimalMarks = marks;
/* Remote off switch: remote-config.json in the GitHub repository. */
async function refreshRemote() {
  if (!S.updateRepo || !tiles.isOnline()) return;
  const changed = await remote.refresh(S.updateRepo).catch(() => false);
  act.log('app', 'remote switches checked', { changed, ...remote.state() });
  applyRemote(true);
}
function applyRemote(live) {
  // A switched-off imagery source: go back to the free default so nothing more is fetched from it.
  if (remote.imageryOff(S.satSource)) {
    setS('satSource', store.DEFAULTS.satSource || 'eox');
    tiles.configure({ satSource: S.satSource });
    if (live) { applyStyle(); toast('An imagery source was switched off by the Rimal owner. Rimal switched back to the free satellite imagery.', 8000); }
  }
  if (remote.isOff('areaDownload') && areaRunning) areaAbort?.abort();
  if (!live) return;
  const msg = remote.message();
  if (msg && S.remoteMsgSeen !== msg) { setS('remoteMsgSeen', msg); openSheet('Notice from Rimal', `<p>${esc(msg)}</p>`); }
  else if (remote.tooOld() && Date.now() - (S.tooOldToldAt || 0) > 24 * 3600e3) { setS('tooOldToldAt', Date.now()); toast(remote.reason('areaDownload'), 9000); }
}

async function boot() {
  state.engineOk = checkEngine();
  S = await withTimeout(store.loadSettings(), 8000, 'Loading settings', { ...store.DEFAULTS });
  marks.settings = Math.round(performance.now());
  // One-time switch to the faster setup after the first field test on a head unit (Android 10, slow GPU).
  if (!S.v4Migrated) { for (const [k, v] of Object.entries({ autoRecord: false, v4Migrated: true })) { S[k] = v; store.saveSetting(k, v); } }
  if (!S.liteMigrated) {
    for (const [k, v] of Object.entries({ lite: true, contours: false, hillshade: false, terrain3d: false, lang: 'en', liteMigrated: true })) { S[k] = v; store.saveSetting(k, v); }
  }
  act.setEnabled(S.activityLog !== false);
  act.log('app', `boot · build ${typeof __BUILD__ !== 'undefined' ? __BUILD__ : 'dev'} · ${native.platform}`, { lite: S.lite, mode: S.mapMode, demo: S.demoGps });
  if (!S.updateRepo && import.meta.env.VITE_UPDATE_REPO) { S.updateRepo = import.meta.env.VITE_UPDATE_REPO; store.saveSetting('updateRepo', S.updateRepo); }
  document.body.classList.toggle('night', !!S.night);
  applyTint();
  tiles.configure({ satSource: S.satSource, customUrl: S.customSatUrl, cacheWhileBrowsing: S.cacheWhileBrowsing });
  await withTimeout(remote.init((await native.appInfo().catch(() => null))?.versionCode), 4000, 'Reading app switches', null);
  applyRemote(false);
  [state.tracks, state.waypoints, state.areas] = await withTimeout(Promise.all([store.getAll('tracks'), store.getAll('waypoints'), store.getAll('areas')]), 8000, 'Loading trips', [[], [], []]);
  marks.trips = Math.round(performance.now());
  await withTimeout(loadMaps(), 12000, 'Opening offline maps', null);
  state.index = await packs.cachedIndex().catch(() => null);
  if (window.__rimalTestRegions && !(S.regions || []).length) S.regions = window.__rimalTestRegions; // automated tests only
  marks.maps = Math.round(performance.now());

  map = new maplibregl.Map({
    container: 'map', style: buildStyle(), center: S.lastView.center, zoom: S.lastView.zoom,
    attributionControl: { compact: true }, maxPitch: 75, dragRotate: true, fadeDuration: 0,
    cancelPendingTileRequestsWhileZooming: true,
    // Lite mode: draw at up to 1.25x pixel density (head-unit GPUs are slow) and keep fewer tiles in memory.
    pixelRatio: S.lite ? Math.min(window.devicePixelRatio || 1, 1.25) : window.devicePixelRatio || 1,
    maxTileCacheSize: S.lite ? 120 : null,
    antialias: !S.lite,
  });
  marks.mapCreated = Math.round(performance.now());
  map.once('load', () => { marks.mapLoaded = Math.round(performance.now()); });
  map.once('idle', () => { marks.firstIdle = Math.round(performance.now()); console.log('RIMAL_TIMING ' + JSON.stringify(marks)); });
  map.addControl(new maplibregl.ScaleControl({ unit: S.units === 'imperial' ? 'imperial' : 'metric' }), 'bottom-left');
  map.once('style.load', () => { applyTerrain(); refreshOverlays(); });
  // Keep the map credits folded into the (i) button so they don't cover the map on phones.
  map.once('load', () => document.querySelectorAll('.maplibregl-compact-show').forEach((el) => el.classList.remove('maplibregl-compact-show')));
  updateNoMapHint();
  window.__rimal = { remote, refreshRemote, onBackButton, sheetBack, appUpdateSheet, startRoute, onFix, setTrackFocus, emergencyNumbers, roughCountry, moreSheet, matcher, getBias: () => bias, correctFix, act, planNight, updateNoMapHint, checkAppUpdate, say, map, state, S, gps, tiles, packs, store, native, checkUpdates, setS, applyStyle, stopRecording, startRoute, startGoto, refreshWeather, attitude, buildReport: (note) => buildReport({ state, S, map, tiles, attitude, native }, note), marks, readPosition, nmea, qiblaSheet, tripDetail, setActivity, regionSheet, settingsSheet, sosSheet, qiblaBearing, batterySheet, convoySheet, aboutSheet, loadPhotos, refreshPhotos, get convoy() { return convoy; } };

  // Log map errors as readable text (default handler prints "[object Object]" in Android logs).
  let mapErrs = 0;
  map.on('error', (e) => { if (++mapErrs <= 50 || mapErrs % 100 === 0) act.log('map', `error ${e.sourceId || ''}: ${e.error?.message || String(e.error)}`, { n: mapErrs }); console.warn('MapError', e.sourceId || '', e.error?.message || String(e.error)); });
  map.once('idle', () => act.log('perf', 'startup timings (ms)', marks));
  map.on('dragstart', (e) => { if (e.originalEvent) unfollow(); });
  map.on('rotate', () => { $('bCompass').querySelector('svg').style.transform = `rotate(${-map.getBearing()}deg)`; });
  map.on('moveend', () => { const c = map.getCenter(); S.lastView = { center: [c.lng, c.lat], zoom: map.getZoom() }; store.saveSetting('lastView', S.lastView); });
  map.on('click', (e) => {
    if (state.plan) { state.plan.points.push([e.lngLat.lng, e.lngLat.lat]); refreshPlan(); renderPlanBar(); return; }
    const f = map.queryRenderedFeatures(e.point, { layers: ['convoy', 'photos', 'wpts', 'rimal-pois'].filter((l) => map.getLayer(l)) })[0];
    if (!f) { if (document.querySelector('.maplibregl-popup')) return; clearTimeout(chromeT); chromeT = setTimeout(() => toggleChrome(), 280); return; }
    if (f.layer.id === 'photos') return photoSheet(f.properties.id);
    if (f.layer.id === 'convoy') return convoySheet();
    if (f.layer.id === 'wpts') { const w = state.waypoints.find((x) => x.id === f.properties.id); if (w) showPointPopup({ lng: w.lon, lat: w.lat }, w.name, w); }
    else showPointPopup({ lng: f.geometry.coordinates[0], lat: f.geometry.coordinates[1] }, f.properties.name);
  });
  map.on('dblclick', () => clearTimeout(chromeT));
  map.on('contextmenu', (e) => { if (!state.plan) showPointPopup(e.lngLat, 'Selected point'); });
  let lp;
  map.on('touchstart', (e) => { if (e.points.length !== 1 || state.plan) return; const ll = e.lngLat; lp = setTimeout(() => showPointPopup(ll, 'Selected point'), 650); });
  ['touchend', 'touchmove', 'touchcancel', 'movestart'].forEach((ev) => map.on(ev, () => clearTimeout(lp)));

  $('bRec').onclick = recMenu;
  $('bMark').onclick = markHere;
  $('bGoto').onclick = gotoSheet;
  $('bBack').onclick = trackBackSheet;
  $('bSearch').onclick = () => searchSheet();
  $('bLib').onclick = tripsSheet;
  $('bMaps').onclick = () => mapsSheet();
  $('bTools').onclick = toolsSheet;
  $('tilt').onclick = () => tiltSheet(); $('tilt').style.cursor = 'pointer'; $('tilt').title = 'Pitch & roll — tap to level or reset';
  $('bMore').onclick = moreSheet;
  $('noMapLater').onclick = () => { state.noMapDismissed = true; updateNoMapHint(); toast('Maps → Updates & files whenever you are ready'); };
  $('noMapBtn').onclick = () => { mapsTab = 'updates'; mapsSheet(); };
  map.on('moveend', () => updateActiveRegion());
  $('noMapDl').onclick = () => {
    const here = state.fix && state.index ? packs.regionAt(state.index, state.fix.lon, state.fix.lat) : null;
    const hasStreetMap = Object.values(state.maps).some((m) => m.kind === 'vector');
    if (!hasStreetMap && [...wantedRegions()].length) { state.noMapDismissed = false; checkUpdates(true); }
    else if (here && !wantedRegions().has(here.id)) { if (S.autoUpdate === 'off') setS('autoUpdate', 'any'); addRegion(here.id); } else regionSheet();
  };
  $('navStop').onclick = stopNav;
  $('navFocus').onclick = () => setTrackFocus(!S.trackFocus);
  $('navFocus').classList.toggle('on', !!S.trackFocus);
  $('planUndo').onclick = () => { state.plan?.points.pop(); refreshPlan(); renderPlanBar(); };
  $('planSave').onclick = savePlan;
  $('planGo').onclick = () => { const p = state.plan; stopPlan(); startRoute(p.points, p.mode === 'measure' ? 'measured line' : 'planned route', false, 'Route: '); };
  $('planClose').onclick = stopPlan;
  $('bZoomIn').onclick = () => map.zoomIn();
  $('bZoomOut').onclick = () => map.zoomOut();
  $('b3d').onclick = () => { setS('terrain3d', !S.terrain3d); applyTerrain(); toast(S.terrain3d ? '3D terrain' : '2D map'); };
  $('bLayer').onclick = () => {
    const order = ['hybrid', 'satellite', 'topo'];
    let next = order[(order.indexOf(S.mapMode) + 1) % 3];
    if (next === 'topo' && !S.baseMap) next = 'hybrid';
    setS('mapMode', next, true);
    toast({ hybrid: 'Satellite + roads', satellite: 'Satellite only', topo: 'Topo map' }[next]);
  };
  $('bTint').onclick = () => { setRedMode(!S.redMode); toast(S.redMode ? `Night-vision screen: ${(TINTS[S.tint] || TINTS.red).label}` : 'Normal screen'); };
  $('bFollow').onclick = () => {
    state.follow = true; $('bFollow').classList.add('on');
    if (state.fix) map.easeTo({ center: [state.fix.lon, state.fix.lat], zoom: Math.max(map.getZoom(), 14) });
    else toast('Waiting for GPS fix…');
  };
  $('bCompass').onclick = () => {
    S.headingUp = !S.headingUp; store.saveSetting('headingUp', S.headingUp);
    $('bCompass').classList.toggle('hu', S.headingUp);
    if (!S.headingUp) map.easeTo({ bearing: 0, padding: { top: 0, bottom: 0, left: 0, right: 0 } });
    toast(S.headingUp ? 'Track-up' : 'North-up');
  };
  $('fields').onclick = (e) => { const c = e.target.closest('[data-slot]'); if (c) fieldPicker(+c.dataset.slot); };
  $('tilt').onclick = tiltSheet;
  $('bCompass').classList.toggle('hu', S.headingUp);
  $('bFollow').classList.add('on');

  renderFields();
  attitude.setCalibration(S.tiltCal);
  attitude.start();
  $('tilt').hidden = true; // shown once the sensor reports
  await restoreLive();
  document.body.classList.toggle('hiking', S.activity === 'hike');
  await loadPhotos(); refreshPhotos(); map.once('idle', refreshPhotos);
  setInterval(carSync, 2000);
  setTimeout(() => { if (S.usbGps) startUsbGps(true); if (S.batteryDevice) startBattery(true); if (S.convoyDevice) startConvoy(true); }, 4000);
  if (!S.disclaimerOk && !window.__rimalSkipAbout) setTimeout(aboutSheet, 1500);
  updateDash();
  setInterval(() => { updateDash(); store.saveSetting('odometer', S.odometer); }, 5000);
  native.keepAwake();
  const unfinished = state.areas.filter((a) => a.status === 'downloading' || a.status === 'partial');
  if (unfinished.length) setTimeout(() => resumeAreaDownloads('app started'), 8000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) setTimeout(() => resumeAreaDownloads('back in Rimal'), 2000); });
  window.addEventListener('online', () => setTimeout(() => resumeAreaDownloads('internet back'), 5000));
  setTimeout(() => { if (navigator.onLine !== false) checkAppUpdate(false).catch(() => {}); }, 20000);
  gps.start(S.demoGps);
  // Background GPS while recording, following a route or on Android Auto, so the phone can be locked.
  setInterval(async () => {
    if (native.isNative && Date.now() - carInfoAt > 15000 && Date.now() - (state.bgCarAt || 0) > 15000) { state.bgCarAt = Date.now(); state.bgCar = await native.carStatus().catch(() => null); }
    const car = native.isNative ? (Date.now() - carInfoAt < 15000 ? carInfo : state.bgCar) : null;
    const want = !!(state.rec?.active || state.nav || car?.connected);
    if (want && !state.askedNotif && native.isNative) { state.askedNotif = true; native.askNotifications(); }
    gps.setBackground(want, state.rec?.active ? 'Recording your trip. Stop recording in Rimal to turn this off.' : car?.connected ? 'Showing your position on the car screen.' : 'Guiding you to your destination.');
  }, 4000);
  act.startHeartbeat(() => ({ snap: matcher.stats.fixes ? Math.round(matcher.stats.snapped / matcher.stats.fixes * 100) + '%' : null, bias: bias?.current()?.map(Math.round) || null, zoom: +map.getZoom().toFixed(1), follow: state.follow, rec: state.rec.active ? state.rec.points.length : 0, nav: !!state.nav, online: tiles.isOnline(), gps: $('gpsState').textContent, acc: state.fix ? Math.round(state.fix.acc) : null, fixAgeS: state.fix ? Math.round((Date.now() - state.fix.t) / 1000) : null }));

  // Status line for automated device tests (Android logcat / iOS console).
  const status = () => console.log('RIMAL_STATUS ' + JSON.stringify({ platform: native.platform, engine: state.engineOk, webgl2: !!document.createElement('canvas').getContext('webgl2'), opfs: !!navigator.storage?.getDirectory, fix: state.fix && [+state.fix.lon.toFixed(4), +state.fix.lat.toFixed(4), state.fix.acc], maps: Object.keys(state.maps).length, styleLoaded: map.isStyleLoaded(), zoom: +map.getZoom().toFixed(1), sensor: attitude.available }));
  const layout = () => console.log('RIMAL_LAYOUT ' + JSON.stringify({ vw: innerWidth, vh: innerHeight, dpr: devicePixelRatio, portrait: matchMedia('(orientation: portrait)').matches, narrow: matchMedia('(max-width: 900px)').matches, rects: ['dash', 'tools', 'map', 'mapBtns'].map((id) => { const e = $(id); const r = e.getBoundingClientRect(); const cs = getComputedStyle(e); return [id, Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height), cs.display, cs.visibility, cs.zIndex]; }), dashW: getComputedStyle(document.documentElement).getPropertyValue('--dash-w') }));
  setTimeout(status, 20000); setTimeout(status, 60000); setTimeout(layout, 25000);

  // Automatic map updates: shortly after start, whenever the connection comes back, and every 6 hours.
  setTimeout(() => checkUpdates(false), 8000);
  setTimeout(refreshRemote, 5000);
  // Keep trying every 2 minutes until one check has succeeded (slow hotspot at start-up).
  const retry = setInterval(() => { if (S.lastUpdateCheck && Date.now() - S.lastUpdateCheck < 6 * 3600e3) return clearInterval(retry); checkUpdates(false); }, 120000);
  window.addEventListener('online', () => { tiles.resetOnline(); setTimeout(() => checkUpdates(false), 3000); refreshRemote(); refreshWeather(); updateNoMapHint(); });
  window.addEventListener('offline', updateNoMapHint);
  setInterval(() => { if (Date.now() - S.lastUpdateCheck > 6 * 3600e3) checkUpdates(false); if (Date.now() - (remote.state().fetchedAt || 0) > 6 * 3600e3) refreshRemote(); refreshWeather(); }, 15 * 60000);
}

if (!native.isNative && 'serviceWorker' in navigator && location.protocol === 'https:') navigator.serviceWorker.register('./sw.js').catch(() => {});

boot().then(() => { window.__rimalReady = true; }).catch((e) => { console.error(e); window.__rimalBootError?.('Startup: ' + (e?.stack || e?.message || e)); window.__rimalShowBootPanel?.('startup error'); toast('Startup error: ' + e.message, 10000); });

// Automated tests and screenshots: open any screen by name.
window.__rimalSheets = { tiltSheet, fuelSheet, gotoSheet, searchSheet, trackBackSheet, tripsSheet, backupSheet, mapsSheet, areaSheet, toolsSheet, weatherSheet, sunSheet, sosSheet, batterySheet, convoySheet, regionSheet, carSheet, qiblaSheet, aboutSheet, activitySheet, starsSheet, fuelLogSheet, checklistSheet, moreSheet, appUpdateSheet, serviceSheet, settingsSheet };
