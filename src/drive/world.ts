// Every town model in the index as one world for the drive game. Towns load as the car nears them and unload when
// it is far away. Buildings get county-wide ids: id = the town's base (buildings in the towns before it in the
// index) + the building's index in its own model, so ids are stable whether or not a town is loaded.
import type { Feature } from 'geojson';
import type { TownIndexEntry } from '../map/townIndex';
import { loadTownModel, ROOF_NAMES, type TownModel } from '../map/townModels';

type XY = [number, number];
interface Addr {
  labels: string[];
  postcodes: string[];
  pc: number[];
}

export interface Loaded {
  slot: number;
  entry: TownIndexEntry;
  model: TownModel;
  addr: Addr | null;
}

const R = 6378137;
const DEG = 180 / Math.PI;
const fromLngLat = (lng: number, lat: number): XY => [(lng / DEG) * R, R * Math.log(Math.tan(Math.PI / 4 + lat / DEG / 2))];
const toLngLat = (x: number, y: number): XY => [(x / R) * DEG, (2 * Math.atan(Math.exp(y / R)) - Math.PI / 2) * DEG];
const CELL = 40; // mercator metres
const cellKey = (cx: number, cy: number) => (cx + 1e6) * 2e6 + (cy + 1e6);

function pointInRing(px: number, py: number, ring: Float32Array, a: number, b: number) {
  let c = false;
  for (let i = a, j = b - 1; i < b; j = i++) {
    const xi = ring[i * 2], yi = ring[i * 2 + 1], xj = ring[j * 2], yj = ring[j * 2 + 1];
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}

export function pointInLonLatRing(px: number, py: number, ring: number[][]) {
  let c = false;
  for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
    const [xi, yi] = ring[i];
    const [xj, yj] = ring[j];
    if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) c = !c;
  }
  return c;
}

export class World {
  readonly entries: TownIndexEntry[];
  /** first county-wide id of each town */
  readonly base: number[];
  readonly total: number;
  loaded: (Loaded | null)[];
  private pending = new Map<number, Promise<Loaded>>();
  private addrReq = new Map<number, Promise<Addr | null>>();
  private grid = new Map<number, number[]>(); // 40 m cells → county-wide ids
  /** called after a town is added to or removed from the world */
  onChange: (slot: number, loaded: boolean) => void = () => {};

  constructor(entries: TownIndexEntry[]) {
    this.entries = entries;
    let b = 0;
    this.base = entries.map((e) => {
      const s = b;
      b += e.buildings;
      return s;
    });
    this.total = b;
    this.loaded = entries.map(() => null);
  }

  /* ----------------------------------- towns ----------------------------------- */

  slotOfId(g: number) {
    let lo = 0, hi = this.base.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.base[mid] <= g) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }

  slotOfSlug(slug: string) {
    return this.entries.findIndex((e) => e.slug === slug);
  }

  /** county-wide id of a building given its town and index there (-1 if unknown) */
  id(slug: string, idx: number) {
    const s = this.slotOfSlug(slug);
    return s < 0 || idx < 0 ? -1 : this.base[s] + idx;
  }

  /** The loaded town and local index of a building, or null if its town is not loaded. */
  get(g: number): { L: Loaded; i: number } | null {
    if (g < 0) return null;
    const s = this.slotOfId(g);
    const L = this.loaded[s];
    const i = g - this.base[s];
    return L && i < L.model.info.count ? { L, i } : null;
  }

  /** The town whose boundary contains a point (mercator), or -1. */
  slotAt(x: number, y: number) {
    const [lng, lat] = toLngLat(x, y);
    return this.entries.findIndex((e) => {
      const [w, s, ee, n] = e.bounds;
      return lng >= w && lng <= ee && lat >= s && lat <= n && pointInLonLatRing(lng, lat, e.town.coordinates[0]);
    });
  }

  /** Towns whose modelled area comes within `metres` of a point. */
  slotsNear(x: number, y: number, metres: number) {
    const [lng, lat] = toLngLat(x, y);
    const dLat = metres / 111320, dLng = dLat / Math.cos((lat * Math.PI) / 180);
    const out: number[] = [];
    this.entries.forEach((e, s) => {
      const [w, so, ee, n] = e.bounds;
      if (lng >= w - dLng && lng <= ee + dLng && lat >= so - dLat && lat <= n + dLat) out.push(s);
    });
    return out;
  }

  addresses(slot: number): Promise<Addr | null> {
    let p = this.addrReq.get(slot);
    if (!p) {
      const e = this.entries[slot];
      p = e.addresses
        ? fetch(`${import.meta.env.BASE_URL}models/${e.addresses}`).then((r) => (r.ok ? r.json() : null)).catch(() => null)
        : Promise.resolve(null);
      this.addrReq.set(slot, p);
    }
    return p;
  }

  /** Load a town (once), index its buildings for collisions and targeting. */
  ensure(slot: number): Promise<Loaded> {
    const have = this.loaded[slot];
    if (have) return Promise.resolve(have);
    let p = this.pending.get(slot);
    if (!p) {
      const entry = this.entries[slot];
      p = Promise.all([loadTownModel(entry, 'night'), this.addresses(slot)])
        .then(([model, addr]) => {
          const L: Loaded = { slot, entry, model, addr };
          this.loaded[slot] = L;
          this.index(L);
          this.onChange(slot, true);
          return L;
        })
        .finally(() => this.pending.delete(slot));
      this.pending.set(slot, p);
    }
    return p;
  }

  isLoading(slot: number) {
    return this.pending.has(slot);
  }

  unload(slot: number) {
    const L = this.loaded[slot];
    if (!L) return;
    this.loaded[slot] = null;
    L.model.dispose();
    this.grid.clear();
    for (const o of this.loaded) if (o) this.index(o);
    this.onChange(slot, false);
  }

  private index(L: Loaded) {
    const I = L.model.info;
    const [ox, oy] = L.entry.origin3857;
    const b = this.base[L.slot];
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
          const k = cellKey(cx, cy);
          let list = this.grid.get(k);
          if (!list) this.grid.set(k, (list = []));
          list.push(b + i);
        }
      }
    }
  }

  /* --------------------------------- buildings --------------------------------- */

  cellsNear(x: number, y: number, radius: number): number[] {
    const out: number[] = [];
    const seen = new Set<number>();
    const r = Math.ceil(radius / CELL);
    const bx = Math.floor(x / CELL), by = Math.floor(y / CELL);
    for (let cx = bx - r; cx <= bx + r; cx++) {
      for (let cy = by - r; cy <= by + r; cy++) {
        for (const g of this.grid.get(cellKey(cx, cy)) ?? []) {
          if (!seen.has(g)) {
            seen.add(g);
            out.push(g);
          }
        }
      }
    }
    return out;
  }

  buildingAt(x: number, y: number): number {
    for (const g of this.cellsNear(x, y, 1)) {
      const b = this.get(g);
      if (!b) continue;
      const I = b.L.model.info;
      const [ox, oy] = b.L.entry.origin3857;
      // even-odd over every ring of the building: inside one wing = inside; inside a hole = outside
      let inside = false;
      for (let r = I.ringOff[b.i]; r < I.ringOff[b.i + 1]; r++) {
        if (pointInRing(x - ox, y - oy, I.ring, I.ringStart[r], I.ringStart[r + 1])) inside = !inside;
      }
      if (inside) return g;
    }
    return -1;
  }

  /** Mercator centre of a loaded building. */
  center(g: number): XY | null {
    const b = this.get(g);
    if (!b) return null;
    const [ox, oy] = b.L.entry.origin3857;
    return [b.L.model.info.cx[b.i] + ox, b.L.model.info.cy[b.i] + oy];
  }

  addressOf(g: number) {
    const b = this.get(g);
    return (b && b.L.addr?.labels[b.i]) || '';
  }

  fullAddress(g: number) {
    const b = this.get(g);
    const a = this.addressOf(g);
    if (!b || !a) return '';
    const A = b.L.addr!;
    const pc = A.pc[b.i] >= 0 ? A.postcodes[A.pc[b.i]] : '';
    return `${a}${pc ? `, CT ${pc}` : ''}`;
  }

  /** "#123" in its own town (the number the export uses), plus the town name. */
  tag(g: number) {
    const s = this.slotOfId(g);
    return `#${g - this.base[s]}`;
  }

  townName(g: number) {
    return this.entries[this.slotOfId(g)]?.name.replace(/, [A-Z]{2}$/, '') ?? '';
  }

  describe(g: number) {
    const b = this.get(g);
    if (!b) return '';
    const I = b.L.model.info;
    const lidar = (I.flags[b.i] & 2) !== 0;
    return `${ROOF_NAMES[I.kind[b.i]] ?? '?'} · ${I.height[b.i].toFixed(1)} m · ${lidar ? 'LiDAR' : 'guessed'}`;
  }

  /** The building's outline: every wall edge except the ones where two of its wings meet. */
  outline(g: number): Feature | null {
    const b = this.get(g);
    if (!b) return null;
    const I = b.L.model.info;
    const [ox, oy] = b.L.entry.origin3857;
    const lines: [number, number][][] = [];
    for (let r = I.ringOff[b.i]; r < I.ringOff[b.i + 1]; r++) {
      const a = I.ringStart[r], e = I.ringStart[r + 1];
      let run: [number, number][] = [];
      for (let k = a; k < e; k++) {
        const nx = k + 1 < e ? k + 1 : a;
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

  /** Re-attach saved ratings for a freshly loaded town to whatever building now stands at each saved spot. */
  reattach(slot: number, log: { town: string; idx: number; lng: number; lat: number }[]) {
    const slug = this.entries[slot].slug;
    let moved = 0;
    for (const e of log) {
      if (e.town !== slug || e.idx < 0) continue;
      const [mx, my] = fromLngLat(e.lng, e.lat);
      const g = this.buildingAt(mx, my);
      if (g >= 0 && this.slotOfId(g) === slot && g - this.base[slot] !== e.idx) {
        e.idx = g - this.base[slot];
        moved++;
      }
    }
    return moved;
  }
}
