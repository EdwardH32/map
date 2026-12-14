// Snap-to-road modelled on how Waze does it. Waze's road snapper (Google's maps/gmm/snapping engine, visible in the
// Android app) is a hidden-Markov-model map matcher:
//  - it keeps a few on-segment hypotheses ("Max hypotheses") plus one off-segment (off-road) hypothesis;
//  - each update scores every candidate segment by distance (Gaussian; per-road-type "Road width list" plus a
//    "Position standard deviation") and by heading error ("Max bearing deviation", "bearing_error_std_deg");
//  - moving between segments is weighted by road connectivity ("connectivity_tolerance"), with a small baseline
//    for unconnected jumps; staying on the same road is cheapest, so it does not flicker between parallel roads;
//  - the off-road hypothesis takes over when on-road likelihood falls below a threshold
//    ("off_road_likelihood_threshold");
//  - the result is the map-matched location: the point on the most likely road, with that road's bearing, which is
//    what the car icon is drawn at (a "segment curver" smooths it round corners).
// Road lines come from whatever the basemap has loaded: local GeoJSON ('transportation') or vector tiles ('omt').
import type { Map as MLMap } from 'maplibre-gl';

type XY = [number, number];

/** Matching width per road class in real metres (two-way roads, centreline to edge plus margin). */
const ROAD_HALF_WIDTH: Record<string, number> = { motorway: 9, trunk: 8, primary: 7, secondary: 6.5, tertiary: 6, minor: 5, service: 4 };
const POSITION_SD = 2.5; // metres
const BEARING_SD = (25 * Math.PI) / 180;
const MAX_BEARING_DEV = (70 * Math.PI) / 180;
const MAX_HYPOTHESES = 6;
const CONNECT_TOL = 3; // metres: a road counts as connected if it passes this close to where we were
const T_SAME = 1;
const T_CONNECTED = 0.5;
const T_BASELINE = 0.02;
const OFF_ROAD_LIKELIHOOD = 0.06; // emission of the off-road hypothesis (threshold an on-road match must beat)
const T_ON_OFF = 0.12; // switching between on-road and off-road
const SEARCH_RADIUS = 16; // metres
const CELL = 40; // mercator metres, segment grid
const REQUERY_MOVE = 60;
const REQUERY_MS = 600;

const wrapPi = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));

type GeoJSONish = { type?: string; getData?: () => Promise<GeoJSON.GeoJSON> };
const roadData = new WeakMap<MLMap, Promise<GeoJSON.FeatureCollection | null>>();
const safeSource = (m: MLMap) => {
  try {
    return m.getSource('transportation') ?? m.getSource('omt');
  } catch {
    return undefined; // no style yet
  }
};
const hasRoadGeoJSON = (m: MLMap) => {
  const src = safeSource(m) as unknown as GeoJSONish | undefined;
  return src?.type === 'geojson' && !!src.getData;
};

/** Hand over the road network directly (e.g. the decoded compact road file) instead of reading it back from the map. */
export function registerRoadData(m: MLMap, p: Promise<GeoJSON.FeatureCollection | null>) {
  roadData.set(m, p);
}

/** The whole road network as GeoJSON, read once per map, if the basemap is local GeoJSON (else null). */
export function roadGeoJSON(m: MLMap): Promise<GeoJSON.FeatureCollection | null> {
  let p = roadData.get(m);
  if (p) return p;
  const load = async (): Promise<GeoJSON.FeatureCollection | null> => {
    // wait for the style to have its sources (up to ~20 s)
    for (let i = 0; i < 80 && !safeSource(m); i++) await new Promise((r) => setTimeout(r, 250));
    if (!hasRoadGeoJSON(m)) return null;
    for (let i = 0; i < 40; i++) {
      try {
        const data = await (m.getSource('transportation') as unknown as GeoJSONish).getData!();
        if (data.type === 'FeatureCollection' && data.features.length) return data;
      } catch {
        /* source still loading */
      }
      await new Promise((r) => setTimeout(r, 250));
    }
    return null;
  };
  p = load();
  roadData.set(m, p);
  return p;
}

interface Way {
  cls: string;
  /** x, y pairs in mercator metres */
  pts: Float64Array;
}

interface Hyp {
  w: number;
  s: number; // segment index (from vertex s to s+1)
  x: number;
  y: number;
  /** road bearing aligned with the direction of travel */
  dir: number;
  p: number;
}

export interface Match {
  onRoad: boolean;
  /** map-matched point (on the road centreline when on road) */
  x: number;
  y: number;
  /** road bearing aligned with travel, radians clockwise from north */
  dir: number;
  cls: string;
  /** distance from the raw position to the road, real metres */
  offset: number;
}

export class RoadMatcher {
  private ways: Way[] = [];
  private keys = new Set<string>();
  private grid = new Map<number, number[]>(); // cell → [way, seg, way, seg, …]
  private hyps: Hyp[] = [];
  private pOff = 0.5;
  private at: XY = [Infinity, Infinity];
  private lastQuery = 0;
  /** whole road network loaded (GeoJSON basemap) */
  private whole = false;
  private map: MLMap;
  private fromLngLat: (lng: number, lat: number) => XY;
  /** last result, for debugging and display */
  last: Match | null = null;

  constructor(map: MLMap, fromLngLat: (lng: number, lat: number) => XY) {
    this.map = map;
    this.fromLngLat = fromLngLat;
  }

  reset() {
    this.hyps = [];
    this.pOff = 0.5;
    this.last = null;
  }

  /* --------------------------------- road store --------------------------------- */

  private cellKey(cx: number, cy: number) {
    return (cx + 1e6) * 2e6 + (cy + 1e6);
  }

  /**
   * Pull road lines into a persistent store. A GeoJSON basemap is read once, whole and at full detail; tile copies
   * are not used there, because tiles at different zooms hold differently simplified copies of each road and the
   * match would flick between them (the car shakes). Vector tiles are queried as they load, de-duplicated.
   */
  private ingest(x: number, y: number) {
    this.at = [x, y];
    this.lastQuery = performance.now();
    if (this.whole) return;
    const m = this.map;
    if (roadData.has(m) || hasRoadGeoJSON(m)) {
      this.whole = true;
      roadGeoJSON(m).then((fc) => {
        if (!fc) return void (this.whole = false);
        for (const f of fc.features) this.addFeature(f.properties?.class, f.geometry);
        this.hyps = [];
      });
      return;
    }
    if (!m.getSource('omt')) return;
    for (const f of m.querySourceFeatures('omt', { sourceLayer: 'transportation' })) this.addFeature(f.properties?.class, f.geometry);
  }

  private addFeature(cls: unknown, g: GeoJSON.Geometry | null) {
    if (typeof cls !== 'string' || !(cls in ROAD_HALF_WIDTH) || !g) return;
    const lines = g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : [];
    for (const line of lines) {
      if (line.length < 2) continue;
      const a = line[0], b = line[line.length - 1];
      const key = `${cls}|${a[0].toFixed(6)},${a[1].toFixed(6)}|${b[0].toFixed(6)},${b[1].toFixed(6)}|${line.length}`;
      if (this.keys.has(key)) continue;
      this.keys.add(key);
      const pts = new Float64Array(line.length * 2);
      line.forEach((p, i) => {
        const q = this.fromLngLat(p[0], p[1]);
        pts[i * 2] = q[0];
        pts[i * 2 + 1] = q[1];
      });
      const w = this.ways.push({ cls, pts }) - 1;
      for (let s = 0; s < line.length - 1; s++) {
        const x0 = Math.min(pts[s * 2], pts[s * 2 + 2]), x1 = Math.max(pts[s * 2], pts[s * 2 + 2]);
        const y0 = Math.min(pts[s * 2 + 1], pts[s * 2 + 3]), y1 = Math.max(pts[s * 2 + 1], pts[s * 2 + 3]);
        for (let cx = Math.floor(x0 / CELL); cx <= Math.floor(x1 / CELL); cx++) {
          for (let cy = Math.floor(y0 / CELL); cy <= Math.floor(y1 / CELL); cy++) {
            const k = this.cellKey(cx, cy);
            let list = this.grid.get(k);
            if (!list) this.grid.set(k, (list = []));
            list.push(w, s);
          }
        }
      }
    }
  }

  private project(w: number, s: number, x: number, y: number) {
    const p = this.ways[w].pts;
    const ax = p[s * 2], ay = p[s * 2 + 1], bx = p[s * 2 + 2], by = p[s * 2 + 3];
    const dx = bx - ax, dy = by - ay;
    const len2 = dx * dx + dy * dy || 1e-9;
    const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / len2));
    const px = ax + t * dx, py = ay + t * dy;
    return { x: px, y: py, d: Math.hypot(x - px, y - py), bearing: Math.atan2(dx, dy), t };
  }

  /** Distance (mercator) from a point to the nearest part of a way. */
  private distToWay(w: number, x: number, y: number) {
    const n = this.ways[w].pts.length / 2 - 1;
    let best = Infinity;
    for (let s = 0; s < n; s++) best = Math.min(best, this.project(w, s, x, y).d);
    return best;
  }

  /** Nearest segment of each nearby way. */
  private candidates(x: number, y: number, k: number) {
    const r = SEARCH_RADIUS * k;
    const best = new Map<number, { s: number; x: number; y: number; d: number; bearing: number }>();
    for (let cx = Math.floor((x - r) / CELL); cx <= Math.floor((x + r) / CELL); cx++) {
      for (let cy = Math.floor((y - r) / CELL); cy <= Math.floor((y + r) / CELL); cy++) {
        const list = this.grid.get(this.cellKey(cx, cy));
        if (!list) continue;
        for (let i = 0; i < list.length; i += 2) {
          const w = list[i], s = list[i + 1];
          const pr = this.project(w, s, x, y);
          if (pr.d > r) continue;
          const cur = best.get(w);
          if (!cur || pr.d < cur.d) best.set(w, { s, x: pr.x, y: pr.y, d: pr.d, bearing: pr.bearing });
        }
      }
    }
    return best;
  }

  /* --------------------------------- matching --------------------------------- */

  /**
   * One matcher step.
   * @param travel direction of travel, radians clockwise from north
   * @param speed metres per second (sign ignored); below ~1 m/s heading is not trusted
   * @param k mercator metres per real metre here
   */
  update(x: number, y: number, travel: number, speed: number, k: number): Match {
    if (Math.hypot(x - this.at[0], y - this.at[1]) > REQUERY_MOVE || performance.now() - this.lastQuery > REQUERY_MS) this.ingest(x, y);
    const useBearing = Math.abs(speed) > 1;
    const prev = this.hyps;
    const prevMax = prev.reduce((m, h) => Math.max(m, h.p), 0);
    const next: Hyp[] = [];

    for (const [w, c] of this.candidates(x, y, k)) {
      let dir = c.bearing;
      if (Math.abs(wrapPi(dir - travel)) > Math.PI / 2) dir = wrapPi(dir + Math.PI); // two-way roads
      const dBear = Math.abs(wrapPi(dir - travel));
      if (useBearing && dBear > MAX_BEARING_DEV) continue;
      const sd = Math.hypot(ROAD_HALF_WIDTH[this.ways[w].cls] * 0.6, POSITION_SD) * k;
      let emission = Math.exp(-0.5 * (c.d / sd) ** 2);
      if (useBearing) emission *= Math.exp(-0.5 * (dBear / BEARING_SD) ** 2);
      // Best way to have arrived here: stay on the same road, take a connected one, or jump (baseline).
      let reach = this.pOff * T_ON_OFF;
      for (const h of prev) {
        const t = h.w === w ? T_SAME : this.distToWay(w, h.x, h.y) < CONNECT_TOL * k ? T_CONNECTED : T_BASELINE;
        reach = Math.max(reach, h.p * t);
      }
      if (!prev.length) reach = 1;
      next.push({ w, s: c.s, x: c.x, y: c.y, dir, p: emission * reach });
    }
    const pOff = OFF_ROAD_LIKELIHOOD * Math.max(this.pOff, prevMax * T_ON_OFF, prev.length ? 0 : 0.5);

    next.sort((a, b) => b.p - a.p);
    next.length = Math.min(next.length, MAX_HYPOTHESES);
    const total = next.reduce((s, h) => s + h.p, pOff) || 1;
    for (const h of next) h.p /= total;
    this.pOff = pOff / total;
    this.hyps = next;

    const best = next[0];
    const onRoad = !!best && best.p > this.pOff;
    this.last = onRoad
      ? { onRoad, x: best.x, y: best.y, dir: best.dir, cls: this.ways[best.w].cls, offset: Math.hypot(x - best.x, y - best.y) / k }
      : { onRoad, x, y, dir: travel, cls: '', offset: 0 };
    return this.last;
  }

  /**
   * The point a distance ahead along the matched road, following it round bends and across junctions
   * (continuing as straight as possible). Used to steer the car along the road.
   */
  ahead(dist: number, k: number): XY | null {
    const h = this.hyps[0];
    if (!h || !this.last?.onRoad) return null;
    let w = h.w, s = h.s;
    let x = h.x, y = h.y;
    const pts0 = this.ways[w].pts;
    // walk forward if the road's vertex order matches our direction, else backward
    let fwd = Math.abs(wrapPi(Math.atan2(pts0[s * 2 + 2] - pts0[s * 2], pts0[s * 2 + 3] - pts0[s * 2 + 1]) - h.dir)) < Math.PI / 2;
    let left = dist;
    let dir = h.dir;
    for (let guard = 0; guard < 64 && left > 0; guard++) {
      const p = this.ways[w].pts;
      const n = p.length / 2;
      const vi = fwd ? s + 1 : s; // next vertex
      if (vi < 0 || vi >= n) break;
      const vx = p[vi * 2], vy = p[vi * 2 + 1];
      const seg = Math.hypot(vx - x, vy - y);
      if (seg >= left) {
        x += ((vx - x) / seg) * left;
        y += ((vy - y) / seg) * left;
        return [x, y];
      }
      left -= seg;
      if (seg > 1e-6) dir = Math.atan2(vx - x, vy - y);
      x = vx;
      y = vy;
      if (fwd ? vi < n - 1 : vi > 0) {
        s = fwd ? s + 1 : s - 1;
        continue;
      }
      // End of this way: continue onto the connected road that goes most nearly straight on.
      let bestW = -1, bestS = 0, bestFwd = true, bestDev = (60 * Math.PI) / 180;
      for (const [cw, c] of this.candidates(x, y, k)) {
        if (cw === w || c.d > CONNECT_TOL * k) continue;
        for (const f of [true, false]) {
          const b = f ? c.bearing : wrapPi(c.bearing + Math.PI);
          const dev = Math.abs(wrapPi(b - dir));
          if (dev < bestDev) {
            bestDev = dev;
            bestW = cw;
            bestS = c.s;
            bestFwd = f;
          }
        }
      }
      if (bestW < 0) break;
      w = bestW;
      s = bestS;
      fwd = bestFwd;
      // start from the projected point on the new road's segment
      const pr = this.project(w, s, x, y);
      x = pr.x;
      y = pr.y;
    }
    return [x + Math.sin(dir) * left, y + Math.cos(dir) * left];
  }
}
