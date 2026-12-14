// Drive mode: WASD a little car around a LiDAR town model and QC-check the buildings.
import { Map as MLMap, setWorkerUrl, type GeoJSONSource } from 'maplibre-gl';
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import 'maplibre-gl/dist/maplibre-gl.css';
import type { FeatureCollection } from 'geojson';
import { MAP_STYLE_NIGHT } from '../config';
import { attachRoads } from '../map/compactRoads';
import { basemapRoadsUrl, buildStyle } from '../map/style';
import { loadTownIndex, viewOverlapsTown } from '../map/townIndex';
import { ROOF_NAMES } from '../map/townModels';
import { CarSprite } from './carSprite';
import { GotoDialog, Nav, fmtDist, type Destination, type SearchHit } from './nav';
import { RoadMatcher, registerRoadData } from './roadSnap';
import { Router } from './router';
import { World, type Loaded } from './world';
import './drive.css';

setWorkerUrl(workerUrl);

/* ----------------------------------- geometry ----------------------------------- */

const R = 6378137;
const DEG = 180 / Math.PI;
const toLngLat = (x: number, y: number): [number, number] => [(x / R) * DEG, (2 * Math.atan(Math.exp(y / R)) - Math.PI / 2) * DEG];
const fromLngLat = (lng: number, lat: number): [number, number] => [(lng / DEG) * R, R * Math.log(Math.tan(Math.PI / 4 + lat / DEG / 2))];
const wrapPi = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));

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
/** every town model in the index; nearby ones are loaded (see updateTowns) */
let world: World | null = null;
const addressOf = (g: number) => world?.addressOf(g) ?? '';
const fullAddress = (g: number) => world?.fullAddress(g) ?? '';
let spot = -1; // building (county-wide id) under random spot-check, -1 = free driving
let target = -1; // building currently highlighted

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
if (basemapRoadsUrl()) registerRoadData(map, attachRoads(map, basemapRoadsUrl()));
const roads = new RoadMatcher(map, fromLngLat);
const router = new Router(map, fromLngLat, toLngLat);
const nav = new Nav(map, router, toLngLat, (m) => toast(m));
(window as unknown as { __map: MLMap }).__map = map;


function install() {
  if (!map.getSource('qc-target')) {
    map.addSource('qc-target', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    map.addSource('qc-marks', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
  }
  for (const L of world?.loaded ?? []) if (L) addTownLayer(L);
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
  const overTown = !!world && world.loaded.some((L) => L && viewOverlapsTown(L.entry, b.getWest(), b.getSouth(), b.getEast(), b.getNorth()));
  const set = (id: string, on: boolean) => {
    if (map.getLayer(id) && map.getLayoutProperty(id, 'visibility') !== (on ? 'visible' : 'none')) {
      map.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
    }
  };
  const model = st.showModel && !!world;
  for (const L of world?.loaded ?? []) if (L) set(`town-${L.entry.slug}`, model);
  set('building-3d', !(model && overTown));
  set('building-roof', !(model && overTown));
}

/* ----------------------------------- town data ---------------------------------- */

const townLayerId = (L: Loaded) => `town-${L.entry.slug}`;
function addTownLayer(L: Loaded) {
  if (!map.isStyleLoaded() && !map.getStyle()) return;
  if (map.getLayer(townLayerId(L))) return;
  map.addLayer(L.model.layer(townLayerId(L)), map.getLayer('qc-target-line') ? 'qc-target-line' : undefined);
}

let lastTownCheck = 0;
let townQueue = Promise.resolve();
let currentSlot = -1;
/** Load towns the car is near (one at a time), drop ones it has left far behind, say which town it is in. */
function updateTowns(now: number) {
  if (!world || now - lastTownCheck < 1000) return;
  lastTownCheck = now;
  const w = world;
  for (const s of w.slotsNear(st.x, st.y, 1500)) {
    if (w.loaded[s] || w.isLoading(s)) continue;
    townQueue = townQueue.then(() => w.ensure(s).then(() => undefined)).catch((err) => console.warn('town', w.entries[s].slug, err));
  }
  const keep = new Set(w.slotsNear(st.x, st.y, 4000));
  const pinned = new Set([spot, target, nav.dest?.idx ?? -1].filter((g) => g >= 0).map((g) => w.slotOfId(g)));
  w.loaded.forEach((L, s) => {
    if (L && !keep.has(s) && !pinned.has(s)) w.unload(s);
  });
  const here = w.slotAt(st.x, st.y);
  if (here >= 0 && here !== currentSlot) {
    if (currentSlot >= 0) toast(`Entering ${w.entries[here].name}`);
    currentSlot = here;
  }
}

async function loadWorld() {
  const idx = await loadTownIndex();
  if (!idx.length) {
    loading.textContent = 'No town models found in /models/index.json';
    return;
  }
  const w = (world = new World(idx));
  w.onChange = (slot, loaded) => {
    const L = w.loaded[slot];
    if (loaded && L) {
      if (w.reattach(slot, log)) lsSet(LS_LOG, log);
      rebuildRated();
      addTownLayer(L);
    } else {
      const id = `town-${w.entries[slot].slug}`;
      if (map.getLayer(id)) map.removeLayer(id);
      if (target >= 0 && !w.get(target)) setTarget(-1);
    }
    applyVisibility();
    chooseLabels();
    renderPanel();
  };
  rebuildRated();
  // First the town the car is in (or the nearest one), behind the loading screen; the rest stream in.
  let first = w.slotAt(st.x, st.y);
  if (first < 0) first = w.slotsNear(st.x, st.y, 3000)[0] ?? 0;
  const e = w.entries[first];
  loading.textContent = `Loading ${e.name} (${e.buildings.toLocaleString()} buildings)…`;
  if (w.slotAt(st.x, st.y) < 0) {
    // saved position outside every town: start in the middle of the first one
    const c = e.town.coordinates[0].reduce((a, p) => [a[0] + p[0] / e.town.coordinates[0].length, a[1] + p[1] / e.town.coordinates[0].length], [0, 0]);
    [st.x, st.y] = fromLngLat(c[0], c[1]);
  }
  await w.ensure(first);
  currentSlot = first;
  loading.remove();
  if (map.isStyleLoaded()) install();
  else map.once('idle', install);
  toast(`${idx.length > 1 ? `${idx.length} towns, ${w.total.toLocaleString()} buildings. ` : ''}${e.name} loaded. Press N for a random spot check.`);
}

const cellsNear = (x: number, y: number, radius: number) => world?.cellsNear(x, y, radius) ?? [];
const buildingAt = (x: number, y: number) => world?.buildingAt(x, y) ?? -1;

/* ---------------------------------- targeting ----------------------------------- */

const targetFeature = (g: number) => world?.outline(g) ?? null;
const describe = (g: number) => world?.describe(g) ?? '';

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
  if (spot >= 0 && world?.get(spot)) return setTarget(spot);
  if (!world) return;
  const k = 1 / Math.cos(Math.atan(Math.sinh(st.y / R)));
  const fx = Math.sin(st.heading + st.orbit), fy = Math.cos(st.heading + st.orbit);
  let best = -1, bestScore = Infinity;
  for (const g of cellsNear(st.x, st.y, 70 * k)) {
    const c = world.center(g);
    if (!c) continue;
    const dx = (c[0] - st.x) / k, dy = (c[1] - st.y) / k;
    const d = Math.hypot(dx, dy);
    if (d > 70) continue;
    const ahead = d > 0 ? (dx * fx + dy * fy) / d : 1;
    if (ahead < 0.35) continue;
    const score = d * (2 - ahead);
    if (score < bestScore) {
      bestScore = score;
      best = g;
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
/** verdict per county-wide building id */
let rated = new Map<number, Verdict>();
function rebuildRated() {
  rated = new Map(world ? log.map((e) => [world!.id(e.town, e.idx), e.verdict] as [number, Verdict]).filter(([g]) => g >= 0) : []);
}

function chooseLabels() {
  const next: number[] = [];
  if (world && showLabels) {
    const k = 1 / Math.cos(Math.atan(Math.sinh(st.y / R)));
    const look = st.topDown ? null : st.camBearing + st.orbit;
    const range = st.topDown ? 140 : 120;
    const cand: [number, number][] = [];
    for (const i of cellsNear(st.x, st.y, range * k)) {
      const c = world.center(i);
      if (!c) continue;
      const dx = (c[0] - st.x) / k, dy = (c[1] - st.y) / k;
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
    const name = addressOf(i) || world?.tag(i) || '';
    el.textContent = `${v ? (v === 'good' ? '✓ ' : '✗ ') : ''}${name}${isTarget ? ` · ${describe(i)}` : ''}`;
  });
  placeLabels();
}

/** Project each label to the screen with the matrix the model was just drawn with, so they stick to the roofs. */
function placeLabels() {
  if (!world) return;
  const W = map.getCanvas().clientWidth, H = map.getCanvas().clientHeight;
  labelPool.forEach((el, j) => {
    const i = labelSet[j];
    if (i === undefined) return;
    const b = world!.get(i);
    if (!b) {
      el.style.display = 'none';
      return;
    }
    const I = b.L.model.info;
    const m = b.L.model.lastMVP.elements;
    const x = I.cx[b.i], y = I.cy[b.i], z = I.height[b.i] + 1.2;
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
  rebuildRated();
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
  if (!world) return;
  if (verdict === 'missing') {
    const [lng, lat] = toLngLat(st.x, st.y);
    const here = world.slotAt(st.x, st.y);
    log.push({ t: new Date().toISOString(), town: here >= 0 ? world.entries[here].slug : '', idx: -1, lng, lat, kind: '', height: 0, lidar: false, verdict, sample: 'driveby' });
    saveLog();
    toast('Logged a missing building at the car');
    return;
  }
  const b = world.get(target);
  if (!b) {
    toast('No building targeted. Drive up to one, or press N for a spot check');
    return;
  }
  const g = target, i = b.i, slug = b.L.entry.slug;
  const I = b.L.model.info;
  const [lng, lat] = toLngLat(...world.center(g)!);
  const sample = g === spot ? 'random' : 'driveby';
  log = log.filter((e) => !(e.town === slug && e.idx === i));
  log.push({
    t: new Date().toISOString(),
    town: slug,
    idx: i,
    lng: +lng.toFixed(7),
    lat: +lat.toFixed(7),
    kind: ROOF_NAMES[I.kind[i]] ?? '?',
    height: +I.height[i].toFixed(1),
    lidar: (I.flags[i] & 2) !== 0,
    verdict,
    sample,
    address: fullAddress(g) || undefined,
  });
  saveLog();
  toast(`${addressOf(g) || world.tag(g)}: ${VERDICT_LABEL[verdict]}`);
  if (sample === 'random') void spotCheck();
}

/** A random building anywhere in the county (every building equally likely), not yet spot-checked. */
function randomBuilding() {
  if (!world) return -1;
  const done = new Set(log.filter((e) => e.sample === 'random').map((e) => world!.id(e.town, e.idx)));
  let g = -1;
  for (let tries = 0; tries < 50; tries++) {
    g = Math.floor(Math.random() * world.total);
    if (!done.has(g)) break;
  }
  return g;
}

let spotBusy = false;
async function spotCheck() {
  if (!world || spotBusy) return;
  const g = randomBuilding();
  if (g < 0) return;
  spotBusy = true;
  const slot = world.slotOfId(g);
  if (!world.loaded[slot]) toast(`Loading ${world.entries[slot].name}…`);
  try {
    await world.ensure(slot);
  } finally {
    spotBusy = false;
  }
  const b = world.get(g);
  if (!b) return;
  const I = b.L.model.info;
  const i = g;
  spot = g;
  const [tx, ty] = world.center(g)!;
  const k = 1 / Math.cos(Math.atan(Math.sinh(ty / R)));
  const size = Math.sqrt(I.area[b.i]) / k; // true metres
  const d = 16 + size * 0.9;
  // Try 16 directions; take the first where the car sits on open ground with a clear view of the target.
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
  return JSON.stringify({ exported: new Date().toISOString(), towns: [...new Set(log.map((e) => e.town))], summary: summary(), entries: log }, null, 2);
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
  a.download = `qc-${new Date().toISOString().slice(0, 10)}.json`;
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
         <div class="meta"><b>${world?.tag(target) ?? ''}</b> ${world?.townName(target) ?? ''} · ${describe(target)}</div></div>`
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

function destOf(g: number): Destination | null {
  const c = world?.center(g);
  if (!world || !c) return null;
  return { x: c[0], y: c[1], label: addressOf(g) || `Building ${world.tag(g)}, ${world.townName(g)}`, idx: g };
}

/** Destination for any building in the county, loading its town first if need be. */
async function destOfAsync(g: number): Promise<Destination | null> {
  if (!world || g < 0) return null;
  await world.ensure(world.slotOfId(g));
  return destOf(g);
}

/** Address lists per town for the search box, fetched the first time it opens (they are small next to models). */
const addrLists: ({ labels: string[] } | null | undefined)[] = [];
function loadAddressLists() {
  if (!world || addrLists.length) return;
  const w = world;
  w.entries.forEach((_, s) => {
    addrLists[s] = undefined;
    void w.addresses(s).then((a) => {
      addrLists[s] = a ?? null;
      if (goto.open) goto.refresh();
    });
  });
}

/** Destination search: street addresses in every town (nearest towns first), #building in this town, or random. */
function searchDest(q: string): SearchHit[] {
  if (!world) return [];
  const w = world;
  loadAddressLists();
  const k = 1 / Math.cos(Math.atan(Math.sinh(st.y / R)));
  const sub = (g: number, pre = '') => {
    const c = w.center(g);
    const where = c ? `${fmtDist(Math.hypot(c[0] - st.x, c[1] - st.y) / k).replace('now', 'here')} away` : w.townName(g);
    return `${pre}${w.tag(g)} · ${c ? `${w.townName(g)} · ${where}` : where}`;
  };
  const label = (g: number) => {
    const s = w.slotOfId(g);
    return addrLists[s]?.labels[g - w.base[s]] || addressOf(g) || `Building ${w.tag(g)}`;
  };
  const hit = (g: number, pre = ''): SearchHit => ({ label: label(g), sub: sub(g, pre), pick: () => destOfAsync(g) });
  const out: SearchHit[] = [];
  if (!q) {
    out.push({ label: 'Random building', sub: `anywhere in ${w.entries.length > 1 ? 'the county' : 'town'}`, pick: () => destOfAsync(randomBuilding()) });
    if (target >= 0) out.push(hit(target, 'targeted · '));
    return out;
  }
  const num = /^#(\d+)$/.exec(q);
  const here = currentSlot >= 0 ? currentSlot : 0;
  if (num && +num[1] < w.entries[here].buildings) out.push(hit(w.base[here] + +num[1]));
  const ql = q.toLowerCase();
  const starts: number[] = [], within: number[] = [];
  // nearest towns first
  const order = w.entries.map((_, s) => s).sort((a, b) => dist2(a) - dist2(b));
  function dist2(s: number) {
    const [bw, bs, be, bn] = w.entries[s].bounds;
    const [lng, lat] = toLngLat(st.x, st.y);
    const dx = Math.max(bw - lng, 0, lng - be), dy = Math.max(bs - lat, 0, lat - bn);
    return dx * dx + dy * dy;
  }
  for (const s of order) {
    const L = addrLists[s]?.labels;
    if (!L) continue;
    const seen = new Set<string>();
    for (let i = 0; i < L.length && starts.length < 8; i++) {
      const l = L[i];
      if (!l || seen.has(l)) continue;
      const at = l.toLowerCase().indexOf(ql);
      if (at < 0) continue;
      seen.add(l);
      (at === 0 ? starts : within).push(w.base[s] + i);
    }
    if (starts.length >= 8) break;
  }
  for (const g of [...starts, ...within].slice(0, 8 - out.length)) out.push(hit(g));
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
    case 'n': void spotCheck(); break;
    case 'escape': if (nav.active) nav.stop(); else endSpot(); break;
    case 'f': goto.show(); void router.ready(); break; // build the road graph while the driver types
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
  updateTowns(now);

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
loadWorld().catch((err) => {
  loading.textContent = `Could not load the town model: ${err}`;
});
(window as unknown as { __drive: unknown }).__drive = { st, keys, spotCheck, summary, getWorld: () => world, setTarget, roads, disp, nav, router, navigateTo, destOf, searchDest };
