// Drive mode: WASD a little car around a LiDAR town model and QC-check the buildings.
import { Map as MLMap, setWorkerUrl, type GeoJSONSource } from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import 'maplibre-gl/dist/maplibre-gl.css';
import type { Feature, FeatureCollection } from 'geojson';
import { MAP_STYLE_NIGHT } from '../config';
import { buildStyle } from '../map/style';
import { loadTownIndex, viewOverlapsTown, type TownIndexEntry } from '../map/townIndex';
import { loadTownModel, ROOF_NAMES, type TownModel } from '../map/townModels';
import { CarSprite } from './carSprite';
import { GotoDialog, Nav, fmtDist, type Destination, type SearchHit } from './nav';
import { RoadMatcher } from './roadSnap';
import { Router } from './router';
import './drive.css';

setWorkerUrl(workerUrl);

/* ----------------------------------- geometry ----------------------------------- */

const R = 6378137;
const DEG = 180 / Math.PI;
const toLngLat = (x: number, y: number): [number, number] => [(x / R) * DEG, (2 * Math.atan(Math.exp(y / R)) - Math.PI / 2) * DEG];
const fromLngLat = (lng: number, lat: number): [number, number] => [(lng / DEG) * R, R * Math.log(Math.tan(Math.PI / 4 + lat / DEG / 2))];
const wrapPi = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));

function pointInRing(px: number, py: number, ring: Float32Array, a: number, b: number) {
  let c = false;
  for (let i = a, j = b - 1; i < b; j = i++) {
    const xi = ring[i * 2], yi = ring[i * 2 + 1], xj = ring[j * 2], yj = ring[j * 2 + 1];
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}

function pointInLonLatRing(px: number, py: number, ring: number[][]) {
  let c = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}

/* ------------------------------------ state ------------------------------------- */

type Verdict = 'good' | 'roof' | 'height' | 'footprint' | 'other' | 'missing';
const VERDICT_LABEL: Record<Verdict, string> = {
  good: 'Good',
  roof: 'Roof shape wrong',
  height: 'Height wrong',
  footprint: 'Footprint wrong / ghost',
  other: 'Other problem',
  missing: 'Missing building',
};
interface QCEntry {
  t: string;
  town: string;
  idx: number;
  lng: number;
  lat: number;
  kind: string;
  height: number;
  lidar: boolean;
  verdict: Verdict;
  sample: 'random' | 'driveby';
  address?: string;
}

const LS_POS = 'drive-pos';
const LS_LOG = 'qc-log';
// Storage can be missing or throw (sandboxed frames, private mode): never let it break the game.
function lsGet<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v ? (JSON.parse(v) as T) : fallback;
  } catch {
    return fallback;
  }
}
function lsSet(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    /* not available: ratings live for this session only */
  }
}
const saved = lsGet(LS_POS, null) as { x: number; y: number; h: number } | null;
const START = fromLngLat(-73.2562, 41.1417); // downtown Fairfield, Post Rd

const car = new CarSprite();
const st = {
  x: saved?.x ?? START[0],
  y: saved?.y ?? START[1],
  heading: saved?.h ?? 1.2,
  speed: 0,
  camBearing: saved?.h ?? 1.2,
  orbit: 0,
  zoom: 19.2,
  pitch: 62,
  topDown: false,
  ghost: false,
  showModel: true,
  /** ease the car onto the road it is driving along (like a nav app's snap-to-road) */
  snap: true,
};
const keys = new Set<string>();
let log: QCEntry[] = lsGet<QCEntry[]>(LS_LOG, []);
let town: TownModel | null = null;
/** street address per building ('' = none on record), from the model's .addr.json sidecar */
let addr: { labels: string[]; postcodes: string[]; pc: number[] } | null = null;
const addressOf = (i: number) => (i >= 0 && addr?.labels[i]) || '';
const fullAddress = (i: number) => {
  const a = addressOf(i);
  const pc = addr && addr.pc[i] >= 0 ? addr.postcodes[addr.pc[i]] : '';
  return a ? `${a}${pc ? `, CT ${pc}` : ''}` : '';
};
let entry: TownIndexEntry | null = null;
let spot = -1; // building index under random spot-check, -1 = free driving
let target = -1; // building currently highlighted
let inTown: Uint32Array = new Uint32Array(0); // building indices inside the town boundary (spot-check pool)
const grid = new Map<number, number[]>(); // 40 m cells → building indices (for collisions + targeting)
const CELL = 40;
const cellKey = (cx: number, cy: number) => (cx + 4096) * 8192 + (cy + 4096);

/* ------------------------------------- map -------------------------------------- */

// Dark only, Google-Maps-style basemap.
const MAP_STYLE = MAP_STYLE_NIGHT || buildStyle('google');
const map = new MLMap({
  container: 'map',
  style: MAP_STYLE,
  center: toLngLat(st.x, st.y),
  zoom: st.zoom,
  pitch: st.pitch,
  maxPitch: 75,
  interactive: false,
  attributionControl: { compact: true },
});
car.addTo(map);
const roads = new RoadMatcher(map, fromLngLat);
const router = new Router(map, fromLngLat, toLngLat);
const nav = new Nav(map, router, toLngLat, (m) => toast(m));
void router.ready();
(window as unknown as { __map: MLMap }).__map = map;


function install() {
  if (!map.getSource('qc-target')) {
    map.addSource('qc-target', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addSource('qc-marks', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  }
  if (town && !map.getLayer('town')) map.addLayer(town.layer('town'));
  if (!map.getLayer('qc-target-line')) {
    map.addLayer({
      id: 'qc-target-line',
      type: 'line',
      source: 'qc-target',
      paint: { 'line-color': '#8ab4f8', 'line-width': 3, 'line-blur': 0.5 },
    });
    map.addLayer({
      id: 'qc-marks',
      type: 'circle',
      source: 'qc-marks',
      paint: {
        'circle-radius': 5,
        'circle-color': ['match', ['get', 'verdict'], 'good', '#81c995', '#f28b82'],
        'circle-stroke-color': '#202124',
        'circle-stroke-width': 1.5,
      },
    });
  }
  nav.install();
  applyVisibility();
  refreshMarks();
  setTarget(target, true);
}
map.on('style.load', install);

function applyVisibility() {
  if (!map.isStyleLoaded()) return;
  const b = map.getBounds();
  const overTown = !!entry && viewOverlapsTown(entry, b.getWest(), b.getSouth(), b.getEast(), b.getNorth());
  const set = (id: string, on: boolean) => {
    if (map.getLayer(id) && map.getLayoutProperty(id, 'visibility') !== (on ? 'visible' : 'none')) {
      map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
    }
  };
  const model = st.showModel && !!town;
  set('town', model);
  set('building-3d', !(model && overTown));
  set('building-roof', !(model && overTown));
}

/* ----------------------------------- town data ---------------------------------- */

async function loadTown() {
  const idx = await loadTownIndex();
  entry = idx[0] ?? null;
  if (!entry) {
    loading.textContent = 'No town models found in /models/index.json';
    return;
  }
  loading.textContent = `Loading ${entry.name} (${entry.buildings.toLocaleString()} buildings)…`;
  const addrReq = entry.addresses
    ? fetch(`${import.meta.env.BASE_URL}models/${entry.addresses}`).then((r) => (r.ok ? r.json() : null)).catch(() => null)
    : Promise.resolve(null);
  town = await loadTownModel(entry, 'night');
  addr = await addrReq;
  const I = town.info;
  const [ox, oy] = entry.origin3857;
  const pool: number[] = [];
  const ring = entry.town.coordinates[0];
  for (let i = 0; i < I.count; i++) {
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let k = I.ringStart[I.ringOff[i]]; k < I.ringStart[I.ringOff[i + 1]]; k++) {
      const x = I.ring[k * 2] + ox, y = I.ring[k * 2 + 1] + oy;
      if (x < x0) x0 = x;
      if (x > x1) x1 = x;
      if (y < y0) y0 = y;
      if (y > y1) y1 = y;
    }
    for (let cx = Math.floor(x0 / CELL); cx <= Math.floor(x1 / CELL); cx++) {
      for (let cy = Math.floor(y0 / CELL); cy <= Math.floor(y1 / CELL); cy++) {
        const k = cellKey(cx - Math.floor(ox / CELL), cy - Math.floor(oy / CELL));
        let list = grid.get(k);
        if (!list) grid.set(k, (list = []));
        list.push(i);
      }
    }
    const [lng, lat] = toLngLat(I.cx[i] + ox, I.cy[i] + oy);
    if (pointInLonLatRing(lng, lat, ring)) pool.push(i);
  }
  inTown = Uint32Array.from(pool);
  // Ratings are keyed by building index, which changes whenever the model is rebuilt: re-attach each one to
  // whatever building now stands at its saved location.
  let moved = 0;
  for (const e of log) {
    if (e.idx < 0) continue;
    const [mx, my] = fromLngLat(e.lng, e.lat);
    const j = buildingAt(mx, my);
    if (j >= 0 && j !== e.idx) {
      e.idx = j;
      moved++;
    }
  }
  if (moved) saveLog();
  loading.remove();
  if (map.isStyleLoaded()) install();
  else map.once('idle', install);
  toast(`${entry.name}: ${I.count.toLocaleString()} buildings loaded. Press N for a random spot check.`);
}

function cellsNear(x: number, y: number, radius: number): number[] {
  if (!entry) return [];
  const [ox, oy] = entry.origin3857;
  const out: number[] = [];
  const seen = new Set<number>();
  const r = Math.ceil(radius / CELL);
  const bx = Math.floor(x / CELL) - Math.floor(ox / CELL);
  const by = Math.floor(y / CELL) - Math.floor(oy / CELL);
  for (let cx = bx - r; cx <= bx + r; cx++) {
    for (let cy = by - r; cy <= by + r; cy++) {
      for (const i of grid.get(cellKey(cx, cy)) ?? []) {
        if (!seen.has(i)) {
          seen.add(i);
          out.push(i);
        }
      }
    }
  }
  return out;
}

function buildingAt(x: number, y: number): number {
  if (!town || !entry) return -1;
  const I = town.info;
  const [ox, oy] = entry.origin3857;
  for (const i of cellsNear(x, y, 1)) {
    // even-odd over every ring of the building: inside one wing = inside; inside a hole = outside
    let inside = false;
    for (let r = I.ringOff[i]; r < I.ringOff[i + 1]; r++) {
      if (pointInRing(x - ox, y - oy, I.ring, I.ringStart[r], I.ringStart[r + 1])) inside = !inside;
    }
    if (inside) return i;
  }
  return -1;
}

/* ---------------------------------- targeting ----------------------------------- */

function targetFeature(i: number): Feature | null {
  if (!town || !entry || i < 0) return null;
  const I = town.info;
  const [ox, oy] = entry.origin3857;
  // The building's outline: every wall edge except the ones where two of its wings meet.
  const lines: [number, number][][] = [];
  for (let r = I.ringOff[i]; r < I.ringOff[i + 1]; r++) {
    const a = I.ringStart[r], b = I.ringStart[r + 1];
    let run: [number, number][] = [];
    for (let k = a; k < b; k++) {
      const nx = k + 1 < b ? k + 1 : a;
      if (I.inner[k]) {
        if (run.length > 1) lines.push(run);
        run = [];
        continue;
      }
      if (!run.length) run.push(toLngLat(I.ring[k * 2] + ox, I.ring[k * 2 + 1] + oy));
      run.push(toLngLat(I.ring[nx * 2] + ox, I.ring[nx * 2 + 1] + oy));
    }
    if (run.length > 1) lines.push(run);
  }
  return { type: 'Feature', properties: {}, geometry: { type: 'MultiLineString', coordinates: lines } };
}

function describe(i: number) {
  if (!town) return '';
  const I = town.info;
  const lidar = (I.flags[i] & 2) !== 0;
  return `${ROOF_NAMES[I.kind[i]] ?? '?'} · ${I.height[i].toFixed(1)} m · ${lidar ? 'LiDAR' : 'guessed'}`;
}

function setTarget(i: number, force = false) {
  if (i === target && !force) return;
  target = i;
  const src = map.getSource('qc-target') as GeoJSONSource | undefined;
  const f = targetFeature(i);
  src?.setData({ type: 'FeatureCollection', features: f ? [f] : [] });
  chooseLabels();
  renderPanel();
}

/** The building the driver is looking at: closest one ahead, within 70 m. */
function pickTarget() {
  if (spot >= 0) return setTarget(spot);
  if (!town || !entry) return;
  const I = town.info;
  const [ox, oy] = entry.origin3857;
  const k = 1 / Math.cos(Math.atan(Math.sinh(st.y / R)));
  const fx = Math.sin(st.heading + st.orbit), fy = Math.cos(st.heading + st.orbit);
  let best = -1, bestScore = Infinity;
  for (const i of cellsNear(st.x, st.y, 70 * k)) {
    const dx = (I.cx[i] + ox - st.x) / k, dy = (I.cy[i] + oy - st.y) / k;
    const d = Math.hypot(dx, dy);
    if (d > 70) continue;
    const ahead = d > 0 ? (dx * fx + dy * fy) / d : 1;
    if (ahead < 0.35) continue;
    const score = d * (2 - ahead);
    if (score < bestScore) {
      bestScore = score;
      best = i;
    }
  }
  setTarget(best);
}

/* ------------------------------- building numbers ------------------------------- */

// Every building near the car gets a floating "#1234" over its roof: the same number the panel and the export use.
const MAX_LABELS = 36;
const labelsEl = document.getElementById('labels')!;
const labelPool: HTMLDivElement[] = [];
let labelSet: number[] = [];
let showLabels = true;
let rated = new Map<number, Verdict>(log.map((e) => [e.idx, e.verdict]));

function chooseLabels() {
  const next: number[] = [];
  if (town && entry && showLabels) {
    const I = town.info;
    const [ox, oy] = entry.origin3857;
    const k = 1 / Math.cos(Math.atan(Math.sinh(st.y / R)));
    const look = st.topDown ? null : st.camBearing + st.orbit;
    const range = st.topDown ? 140 : 120;
    const cand: [number, number][] = [];
    for (const i of cellsNear(st.x, st.y, range * k)) {
      const dx = (I.cx[i] + ox - st.x) / k, dy = (I.cy[i] + oy - st.y) / k;
      const d = Math.hypot(dx, dy);
      if (d > range) continue;
      if (look !== null && d > 15 && (dx * Math.sin(look) + dy * Math.cos(look)) / d < -0.2) continue;
      if (!addressOf(i) && !rated.has(i)) continue; // sheds and garages: no address, no label
      cand.push([d, i]);
    }
    cand.sort((a, b) => a[0] - b[0]);
    for (const [, i] of cand.slice(0, MAX_LABELS)) next.push(i);
  }
  if (target >= 0 && !next.includes(target)) next.push(target);
  labelSet = next;
  while (labelPool.length < labelSet.length) {
    const el = document.createElement('div');
    el.className = 'bnum';
    labelsEl.appendChild(el);
    labelPool.push(el);
  }
  labelPool.forEach((el, j) => {
    const i = labelSet[j];
    if (i === undefined) {
      el.style.display = 'none';
      return;
    }
    const v = rated.get(i);
    const isTarget = i === target;
    el.className = `bnum${isTarget ? (i === spot ? ' spot' : ' target') : ''}${v ? (v === 'good' ? ' good' : ' bad') : ''}`;
    const name = addressOf(i) || `#${i}`;
    el.textContent = `${v ? (v === 'good' ? '✓ ' : '✗ ') : ''}${name}${isTarget ? ` · ${describe(i)}` : ''}`;
  });
  placeLabels();
}

/** Project each label to the screen with the matrix the model was just drawn with, so they stick to the roofs. */
function placeLabels() {
  if (!town) return;
  const I = town.info;
  const m = town.lastMVP.elements;
  const W = map.getCanvas().clientWidth, H = map.getCanvas().clientHeight;
  labelPool.forEach((el, j) => {
    const i = labelSet[j];
    if (i === undefined) return;
    const x = I.cx[i], y = I.cy[i], z = I.height[i] + 1.2;
    const cw = m[3] * x + m[7] * y + m[11] * z + m[15];
    if (cw <= 0) {
      el.style.display = 'none';
      return;
    }
    const sx = ((m[0] * x + m[4] * y + m[8] * z + m[12]) / cw + 1) * 0.5 * W;
    const sy = (1 - (m[1] * x + m[5] * y + m[9] * z + m[13]) / cw) * 0.5 * H;
    if (sx < -60 || sx > W + 60 || sy < -30 || sy > H + 30) {
      el.style.display = 'none';
      return;
    }
    el.style.display = '';
    el.style.transform = `translate(${sx.toFixed(1)}px, ${sy.toFixed(1)}px) translate(-50%, -100%)`;
    el.style.zIndex = i === target ? '2000' : String(1000 - j); // nearest on top
  });
}
map.on('render', placeLabels);

/* ---------------------------------- QC actions ---------------------------------- */

function saveLog() {
  lsSet(LS_LOG, log);
  rated = new Map(log.map((e) => [e.idx, e.verdict]));
  chooseLabels();
  refreshMarks();
  renderPanel();
}

function refreshMarks() {
  const src = map.getSource('qc-marks') as GeoJSONSource | undefined;
  if (!src) return;
  const fc: FeatureCollection = {
    type: 'FeatureCollection',
    features: log.map((e) => ({ type: 'Feature', properties: { verdict: e.verdict }, geometry: { type: 'Point', coordinates: [e.lng, e.lat] } })),
  };
  src.setData(fc);
}

function rate(verdict: Verdict) {
  if (!town || !entry) return;
  const [ox, oy] = entry.origin3857;
  if (verdict === 'missing') {
    const [lng, lat] = toLngLat(st.x, st.y);
    log.push({ t: new Date().toISOString(), town: entry.slug, idx: -1, lng, lat, kind: '', height: 0, lidar: false, verdict, sample: 'driveby' });
    saveLog();
    toast('Logged a missing building at the car');
    return;
  }
  const i = target;
  if (i < 0) {
    toast('No building targeted. Drive up to one, or press N for a spot check');
    return;
  }
  const I = town.info;
  const [lng, lat] = toLngLat(I.cx[i] + ox, I.cy[i] + oy);
  const sample = i === spot ? 'random' : 'driveby';
  log = log.filter((e) => !(e.town === entry!.slug && e.idx === i));
  log.push({
    t: new Date().toISOString(),
    town: entry.slug,
    idx: i,
    lng: +lng.toFixed(7),
    lat: +lat.toFixed(7),
    kind: ROOF_NAMES[I.kind[i]] ?? '?',
    height: +I.height[i].toFixed(1),
    lidar: (I.flags[i] & 2) !== 0,
    verdict,
    sample,
    address: fullAddress(i) || undefined,
  });
  saveLog();
  toast(`${addressOf(i) || `#${i}`}: ${VERDICT_LABEL[verdict]}`);
  if (sample === 'random') spotCheck();
}

function spotCheck() {
  if (!town || !entry || !inTown.length) return;
  const I = town.info;
  const [ox, oy] = entry.origin3857;
  const done = new Set(log.filter((e) => e.sample === 'random').map((e) => e.idx));
  let i = -1;
  for (let tries = 0; tries < 50; tries++) {
    i = inTown[Math.floor(Math.random() * inTown.length)];
    if (!done.has(i)) break;
  }
  spot = i;
  const k = 1 / Math.cos(Math.atan(Math.sinh((I.cy[i] + oy) / R)));
  const size = Math.sqrt(I.area[i]) / k; // true metres
  const d = 16 + size * 0.9;
  // Try 16 directions; take the first where the car sits on open ground with a clear view of the target.
  const tx = I.cx[i] + ox, ty = I.cy[i] + oy;
  const start = Math.random() * Math.PI * 2;
  let th = start, fallback = NaN;
  for (let n = 0; n < 16; n++) {
    const a = start + (n * Math.PI * 2) / 16;
    const px = tx + Math.sin(a) * d * k, py = ty + Math.cos(a) * d * k;
    if (buildingAt(px, py) >= 0) continue;
    if (Number.isNaN(fallback)) fallback = a;
    let clear = true;
    for (let t = 0.1; t < 0.9 && clear; t += 0.08) {
      const b = buildingAt(px + (tx - px) * t, py + (ty - py) * t);
      if (b >= 0 && b !== i) clear = false;
    }
    if (clear) {
      fallback = NaN;
      th = a;
      break;
    }
  }
  if (!Number.isNaN(fallback)) th = fallback;
  st.x = tx + Math.sin(th) * d * k;
  st.y = ty + Math.cos(th) * d * k;
  st.heading = st.camBearing = wrapPi(th + Math.PI);
  st.speed = 0;
  st.orbit = 0;
  roads.reset();
  disp.init = false;
  setTarget(i, true);
}

function endSpot() {
  spot = -1;
  chooseLabels();
  renderPanel();
}

function undo() {
  const e = log.pop();
  if (!e) return;
  saveLog();
  toast(`Undid: ${VERDICT_LABEL[e.verdict]}${e.idx >= 0 ? ` on #${e.idx}` : ''}`);
}

function wilson(k: number, n: number): [number, number] {
  if (!n) return [0, 0];
  const z = 1.96, p = k / n, d = 1 + (z * z) / n;
  const c = (p + (z * z) / (2 * n)) / d;
  const h = (z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))) / d;
  return [Math.max(0, c - h), Math.min(1, c + h)];
}

function summary() {
  const rand = log.filter((e) => e.sample === 'random');
  const bad = rand.filter((e) => e.verdict !== 'good');
  const byVerdict: Record<string, number> = {};
  for (const e of log) byVerdict[e.verdict] = (byVerdict[e.verdict] ?? 0) + 1;
  const [lo, hi] = wilson(bad.length, rand.length);
  return { randomChecked: rand.length, randomBad: bad.length, errorRate: rand.length ? bad.length / rand.length : null, ci95: [lo, hi], byVerdict, total: log.length };
}

function exportJSON() {
  return JSON.stringify({ exported: new Date().toISOString(), town: entry?.slug, summary: summary(), entries: log }, null, 2);
}

function exportLog() {
  const dlg = $('export');
  ($('export-text') as HTMLTextAreaElement).value = exportJSON();
  $('export-count').textContent = `${log.length} rating${log.length === 1 ? '' : 's'}`;
  dlg.classList.add('open');
}

function closeExport() {
  $('export').classList.remove('open');
}

async function copyExport() {
  const ta = $('export-text') as HTMLTextAreaElement;
  try {
    await navigator.clipboard.writeText(ta.value);
    toast('Copied. Paste it to Claude or into a .json file');
  } catch {
    ta.focus();
    ta.select();
    toast('Select-all is done: press Ctrl/Cmd+C');
  }
}

function downloadExport() {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([exportJSON()], { type: 'application/json' }));
  a.download = `${entry?.slug ?? 'town'}-qc-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

/* ------------------------------------- HUD -------------------------------------- */

const $ = (id: string) => document.getElementById(id)!;
const loading = $('loading');
const speedEl = $('speed');
const modeEl = $('mode');
const panel = $('panel');
const toastEl = $('toast');
let toastTimer: ReturnType<typeof setTimeout> | undefined;
function toast(msg: string) {
  toastEl.textContent = msg;
  toastEl.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2600);
}

function renderPanel() {
  const s = summary();
  const pct = (v: number) => `${(v * 100).toFixed(1)}%`;
  const esc = (t: string) => t.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
  const where = target >= 0 ? fullAddress(target) : '';
  const tgt =
    target >= 0
      ? `<div class="tgt"><div class="addr">${where ? esc(where) : '<span class="dim">No address on record</span>'}</div>
         <div class="meta"><b>#${target}</b> ${describe(target)}</div></div>`
      : '<div class="tgt dim">No building targeted</div>';
  panel.innerHTML = `
    <div class="ph">${spot >= 0 ? '<span class="badge">SPOT CHECK</span>' : 'Free drive'}
      <span class="row"><button class="chip" data-k="f"><kbd>F</kbd> go to…</button>
      <button class="chip spot-btn" data-k="n"><kbd>N</kbd> ${spot >= 0 ? 'skip' : 'spot check'}</button></span></div>
    ${tgt}
    <div class="keys-rate">
      <button class="chip good" data-k="g"><kbd>G</kbd> good</button><button class="chip" data-k="1"><kbd>1</kbd> roof</button>
      <button class="chip" data-k="2"><kbd>2</kbd> height</button><button class="chip" data-k="3"><kbd>3</kbd> footprint</button>
      <button class="chip" data-k="4"><kbd>4</kbd> other</button><button class="chip" data-k="m"><kbd>M</kbd> missing</button>
    </div>
    <div class="stats">
      <div><b>${s.randomChecked}</b> spot-checked · <b>${s.randomBad}</b> bad</div>
      <div>Error rate: <b>${s.errorRate === null ? '–' : pct(s.errorRate)}</b>
        ${s.randomChecked >= 5 ? `<span class="dim">(95% CI ${pct(s.ci95[0])}–${pct(s.ci95[1])})</span>` : ''}</div>
      <div class="dim row">${s.total} ratings total
        <button class="chip" data-k="x"><kbd>X</kbd> export</button><button class="chip" data-k="z"><kbd>Z</kbd> undo</button></div>
    </div>`;
}

function renderMode() {
  const bits = [st.topDown ? 'top-down' : 'chase cam'];
  if (st.ghost) bits.push('ghost');
  if (!st.showModel) bits.push('generic boxes');
  if (!st.snap) bits.push('free steering');
  modeEl.textContent = bits.join(' · ');
}

/* ---------------------------------- navigation ---------------------------------- */

function destOf(i: number): Destination | null {
  if (!town || !entry || i < 0) return null;
  const [ox, oy] = entry.origin3857;
  return { x: town.info.cx[i] + ox, y: town.info.cy[i] + oy, label: addressOf(i) || `Building #${i}`, idx: i };
}

/** Destination search: street addresses, building numbers (#123), or a random building. */
function searchDest(q: string): SearchHit[] {
  if (!town || !entry) return [];
  const n = town.info.cx.length;
  const k = 1 / Math.cos(Math.atan(Math.sinh(st.y / R)));
  const away = (i: number) => {
    const d = destOf(i)!;
    return `#${i} · ${fmtDist(Math.hypot(d.x - st.x, d.y - st.y) / k).replace('now', 'here')} away`;
  };
  const hit = (i: number, sub?: string): SearchHit => ({ label: addressOf(i) || `Building #${i}`, sub: sub ?? away(i), pick: () => destOf(i) });
  const out: SearchHit[] = [];
  if (!q) {
    out.push({
      label: 'Random building',
      sub: 'somewhere in town',
      pick: () => (inTown.length ? destOf(inTown[Math.floor(Math.random() * inTown.length)]) : null),
    });
    if (target >= 0) out.push(hit(target, `targeted · ${away(target)}`));
    return out;
  }
  const num = /^#?(\d+)$/.exec(q);
  if (num && q.startsWith('#') && +num[1] < n) out.push(hit(+num[1]));
  if (addr) {
    const ql = q.toLowerCase();
    const seen = new Set<string>();
    const starts: number[] = [], within: number[] = [];
    for (let i = 0; i < addr.labels.length && starts.length < 8; i++) {
      const l = addr.labels[i];
      if (!l || seen.has(l)) continue;
      const at = l.toLowerCase().indexOf(ql);
      if (at < 0) continue;
      seen.add(l);
      (at === 0 ? starts : within).push(i);
    }
    for (const i of [...starts, ...within].slice(0, 8 - out.length)) out.push(hit(i));
  }
  if (!out.length && num && +num[1] < n) out.push(hit(+num[1]));
  return out;
}

function navigateTo(d: Destination) {
  const reversing = st.speed < -0.5;
  toast(`Route to ${d.label}`);
  void nav.go(d, [st.x, st.y], reversing ? wrapPi(st.heading + Math.PI) : st.heading);
}

const goto = new GotoDialog(searchDest, navigateTo);

/* ------------------------------------ input ------------------------------------- */

function action(k: string) {
  switch (k) {
    case 'n': spotCheck(); break;
    case 'escape': if (nav.active) nav.stop(); else endSpot(); break;
    case 'f': goto.show(); break;
    case 'p': nav.toggleAutopilot(); break;
    case 'g': rate('good'); break;
    case '1': rate('roof'); break;
    case '2': rate('height'); break;
    case '3': rate('footprint'); break;
    case '4': rate('other'); break;
    case 'm': rate('missing'); break;
    case 'z': undo(); break;
    case 'x': exportLog(); break;
    case 'k': st.snap = !st.snap; toast(st.snap ? 'Snap to road on' : 'Snap to road off: free steering'); renderMode(); break;
    case 'c': st.topDown = !st.topDown; renderMode(); break;
    case 'v': st.ghost = !st.ghost; toast(st.ghost ? 'Ghost mode: drive through buildings' : 'Collisions on'); renderMode(); break;
    case 'b': st.showModel = !st.showModel; applyVisibility(); toast(st.showModel ? 'LiDAR model' : 'Generic OSM boxes (compare)'); renderMode(); break;
    case 'r': st.orbit = 0; break;
    case 'h': document.body.classList.toggle('hide-help'); break;
    case 'l':
      showLabels = !showLabels;
      chooseLabels();
      toast(showLabels ? 'Building numbers on' : 'Building numbers off');
      break;
    case '=': case '+': st.zoom = Math.min(20.5, st.zoom + 0.5); break;
    case '-': case '_': st.zoom = Math.max(14, st.zoom - 0.5); break;
    case '[': st.pitch = Math.max(0, st.pitch - 5); break;
    case ']': st.pitch = Math.min(75, st.pitch + 5); break;
  }
}

addEventListener('keydown', (e) => {
  if (e.metaKey || e.ctrlKey || (e.target as HTMLElement).tagName === 'TEXTAREA') return;
  if (goto.open) return;
  if ($('export').classList.contains('open')) {
    if (e.key === 'Escape') closeExport();
    return;
  }
  const k = e.key.toLowerCase();
  if (['arrowup', 'arrowdown', 'arrowleft', 'arrowright', ' ', 'f'].includes(k)) e.preventDefault(); // f: don't type into the search box it opens
  keys.add(k);
  if (!e.repeat) action(k);
});
document.addEventListener('click', (e) => {
  const b = (e.target as HTMLElement).closest<HTMLElement>('[data-k]');
  if (b?.dataset.k) action(b.dataset.k);
});
$('export-close').addEventListener('click', closeExport);
$('export-copy').addEventListener('click', copyExport);
$('export-dl').addEventListener('click', downloadExport);

// Touch: hold-to-drive pedals and steering.
for (const b of document.querySelectorAll<HTMLElement>('[data-hold]')) {
  const k = b.dataset.hold!;
  const up = () => {
    keys.delete(k);
    b.classList.remove('on');
  };
  b.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    b.setPointerCapture(e.pointerId);
    keys.add(k);
    b.classList.add('on');
  });
  b.addEventListener('pointerup', up);
  b.addEventListener('pointercancel', up);
  b.addEventListener('lostpointercapture', up);
}

// Keys only reach the page while it has focus (it may sit inside a frame): say so instead of silently ignoring them.
const focusEl = $('focus');
const syncFocus = () => focusEl.classList.toggle('show', !document.hasFocus() && !matchMedia('(pointer: coarse)').matches);
addEventListener('focus', syncFocus);
addEventListener('blur', syncFocus);
focusEl.addEventListener('click', () => {
  window.focus();
  focusEl.classList.remove('show');
});
setTimeout(syncFocus, 300);
addEventListener('keyup', (e) => keys.delete(e.key.toLowerCase()));
addEventListener('blur', () => keys.clear());
addEventListener('wheel', (e) => {
  st.zoom = Math.min(20.5, Math.max(14, st.zoom - e.deltaY * 0.0015));
}, { passive: true });

/* ------------------------------------- loop ------------------------------------- */

let last = performance.now();
let lastTarget = 0;
let lastSave = 0;
/** snap-to-road steering assist, current turn rate (rad/s) */
let assistYaw = 0;
let bonkUntil = 0;
/**
 * Where the car is drawn: the map-matched position (Waze draws the matched location, not the raw one). Only the
 * correction from raw to matched is eased, so the car never trails behind along the road.
 */
const disp = { x: 0, y: 0, h: 0, cx: 0, cy: 0, init: false };

function frame(now: number) {
  const dt = Math.min(0.05, (now - last) / 1000);
  last = now;
  const down = (...ks: string[]) => ks.some((k) => keys.has(k));
  const throttle = (down('w', 'arrowup') ? 1 : 0) - (down('s', 'arrowdown') ? 1 : 0);
  const steerIn = (down('d', 'arrowright') ? 1 : 0) - (down('a', 'arrowleft') ? 1 : 0);
  const boost = keys.has('shift');
  const vmax = boost ? 62 : 31; // m/s ≈ 140 / 70 mph
  const sgn = Math.sign(st.speed);

  if (throttle > 0) st.speed += (st.speed < 0 ? 16 : boost ? 13 : 7) * dt;
  else if (throttle < 0) st.speed -= (st.speed > 0 ? 16 : 6) * dt;
  else st.speed -= sgn * Math.min(Math.abs(st.speed), 3 * dt);
  if (keys.has(' ')) st.speed -= sgn * Math.min(Math.abs(st.speed), 24 * dt);
  if (st.speed > vmax) st.speed = Math.max(vmax, st.speed - 10 * dt);
  st.speed = Math.max(-10, st.speed);
  // Autopilot: holds the speed the route allows (slowing for turns, stopping at the end). Braking takes over.
  if (nav.autopilot && nav.active) {
    if (throttle < 0 || keys.has(' ')) {
      nav.autopilot = false;
      toast('Autopilot off');
    } else if (throttle === 0) {
      const v = nav.targetSpeed();
      if (v !== null) st.speed += Math.max(-6 * dt, Math.min(4 * dt, v - st.speed));
    }
  }

  const grip = Math.min(1, Math.abs(st.speed) / 4) / (1 + Math.abs(st.speed) / 28);
  st.heading = wrapPi(st.heading + steerIn * 2.0 * grip * Math.sign(st.speed || 1) * dt);
  car.braking = keys.has(' ') || (throttle < 0 && st.speed > 0.5) || (throttle > 0 && st.speed < -0.5);

  if (st.speed !== 0) {
    // web-mercator metres per real metre at this latitude
    const k = 1 / Math.cos(Math.atan(Math.sinh(st.y / R)));
    const nx = st.x + Math.sin(st.heading) * st.speed * dt * k;
    const ny = st.y + Math.cos(st.heading) * st.speed * dt * k;
    const nose = 2.4 * Math.sign(st.speed) * k;
    const hit = !st.ghost && (buildingAt(nx + Math.sin(st.heading) * nose, ny + Math.cos(st.heading) * nose) >= 0 || buildingAt(nx, ny) >= 0);
    if (hit) {
      if (Math.abs(st.speed) > 6 && now > bonkUntil) toast('Bonk. (V = ghost mode)');
      bonkUntil = now + 1200;
      st.speed = -st.speed * 0.25;
    } else {
      st.x = nx;
      st.y = ny;
    }
    // Snap to road, the Waze way: an HMM map matcher picks the road we are on (see roadSnap.ts), then the car is
    // steered at a point a little way ahead along that road (pure pursuit, with a virtual wheel that eases in and
    // out). Steering hands control straight back; drive off the road and the matcher's off-road state takes over.
    let assistTarget = 0;
    const reversing = st.speed < 0;
    const travel = reversing ? wrapPi(st.heading + Math.PI) : st.heading;
    const m = roads.update(st.x, st.y, travel, st.speed, k);
    const auto = nav.autopilot && nav.active;
    if (!steerIn && Math.abs(st.speed) > 1.5 && (auto || (st.snap && m.onRoad))) {
      // autopilot follows the route through junctions; plain snap keeps to the road it is on
      const t = (auto && nav.steerPoint(6 + 0.45 * Math.abs(st.speed))) || (st.snap && m.onRoad ? roads.ahead((7 + 0.55 * Math.abs(st.speed)) * k, k) : null);
      if (t) {
        const dir = Math.atan2(t[0] - st.x, t[1] - st.y);
        const want = reversing ? wrapPi(dir + Math.PI) : dir;
        assistTarget = Math.max(-0.9, Math.min(0.9, wrapPi(want - st.heading) * 2.2)); // rad/s
      }
    }
    assistYaw += (assistTarget - assistYaw) * Math.min(1, dt * (steerIn ? 12 : 3.5));
    st.heading = wrapPi(st.heading + assistYaw * dt);
  }

  nav.update(now, st.x, st.y, st.heading, st.speed);

  // Orbit (Q/E) and a chase camera that lags slightly behind the car's heading.
  if (down('q')) st.orbit = wrapPi(st.orbit - 1.6 * dt);
  if (down('e')) st.orbit = wrapPi(st.orbit + 1.6 * dt);
  st.camBearing = wrapPi(st.camBearing + wrapPi(st.heading - st.camBearing) * Math.min(1, dt * 3.5));

  // Display position: ease towards the matched point on the road and the road's bearing (Waze's segment curver
  // does this job), or towards the raw position when off road, steering, or with snap off.
  const mt = roads.last;
  const matched = st.snap && !!mt && mt.onRoad && Math.abs(st.speed) > 0.5;
  const gh = matched && !steerIn ? (st.speed < 0 ? wrapPi(mt.dir + Math.PI) : mt.dir) : st.heading;
  if (!disp.init) Object.assign(disp, { h: st.heading, cx: 0, cy: 0, init: true });
  const ease = Math.min(1, dt / 0.3);
  disp.cx += ((matched ? mt.x - st.x : 0) - disp.cx) * ease;
  disp.cy += ((matched ? mt.y - st.y : 0) - disp.cy) * ease;
  disp.x = st.x + disp.cx;
  disp.y = st.y + disp.cy;
  disp.h = wrapPi(disp.h + wrapPi(gh - disp.h) * Math.min(1, dt / 0.15));
  const ll = toLngLat(disp.x, disp.y);
  car.lngLat = ll;
  car.heading = disp.h;
  car.topDown = st.topDown;
  car.update();
  const speedZoom = Math.min(1.8, Math.abs(st.speed) / 34);
  map.jumpTo({
    center: ll,
    zoom: st.zoom - speedZoom,
    bearing: st.topDown ? 0 : (st.camBearing + st.orbit) * DEG,
    pitch: st.topDown ? 0 : st.pitch,
    padding: { top: st.topDown ? 0 : innerHeight * 0.32, bottom: 0, left: 0, right: 0 },
  });

  speedEl.textContent = String(Math.round(Math.abs(st.speed) * 2.23694));
  speedEl.parentElement!.classList.toggle('boost', boost && st.speed > 31);

  if (now - lastTarget > 120) {
    lastTarget = now;
    pickTarget();
    chooseLabels();
    applyVisibility();
  }
  if (now - lastSave > 1000) {
    lastSave = now;
    lsSet(LS_POS, { x: st.x, y: st.y, h: st.heading });
  }
  requestAnimationFrame(frame);
}

renderPanel();
renderMode();
requestAnimationFrame(frame);
loadTown().catch((err) => {
  loading.textContent = `Could not load the town model: ${err}`;
});
(window as unknown as { __drive: unknown }).__drive = { st, keys, spotCheck, summary, getTown: () => town, setTarget, roads, disp, nav, router, navigateTo, destOf, searchDest };
