// Snap-to-road, like a nav app snapping the car icon onto the street: read the road lines the basemap has loaded
// near the car and find the one the car is driving along (close by and pointing roughly the same way).
// Works with either basemap: local GeoJSON ('transportation' source) or vector tiles ('omt', layer 'transportation').
import type { Map as MLMap } from 'maplibre-gl';

type XY = [number, number];

const DRIVABLE = new Set(['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'minor', 'service']);
/** How far from the centreline (real metres) a road still holds the car: about half its width plus a margin. */
const HOLD: Record<string, number> = { motorway: 11, trunk: 10, primary: 9, secondary: 8, tertiary: 8, minor: 7, service: 5 };
/** Only roads within this angle of the direction of travel can catch the car (so side streets don't grab it). */
const MAX_ANGLE = (38 * Math.PI) / 180;
const QUERY_RADIUS = 220; // mercator metres kept around the car
const REQUERY_MOVE = 60;
const REQUERY_MS = 500;

export interface Snap {
  /** nearest point on the road centreline (mercator metres) */
  x: number;
  y: number;
  /** road direction closest to the direction of travel, radians clockwise from north */
  dir: number;
  /** distance to the centreline, mercator metres */
  dist: number;
  cls: string;
}

const wrapPi = (a: number) => Math.atan2(Math.sin(a), Math.cos(a));

export class RoadSnapper {
  private segs: Float64Array = new Float64Array(0); // ax, ay, bx, by per segment
  private cls: string[] = [];
  private at: XY = [Infinity, Infinity];
  private lastQuery = 0;

  private map: MLMap;
  private fromLngLat: (lng: number, lat: number) => XY;

  constructor(map: MLMap, fromLngLat: (lng: number, lat: number) => XY) {
    this.map = map;
    this.fromLngLat = fromLngLat;
  }

  private query(x: number, y: number) {
    const m = this.map;
    const opts = m.getSource('transportation')
      ? { id: 'transportation', layer: undefined }
      : m.getSource('omt')
        ? { id: 'omt', layer: 'transportation' }
        : null;
    if (!opts) return;
    const feats = m.querySourceFeatures(opts.id, opts.layer ? { sourceLayer: opts.layer } : undefined);
    const out: number[] = [];
    const cls: string[] = [];
    const r2 = QUERY_RADIUS * QUERY_RADIUS;
    for (const f of feats) {
      const c = f.properties?.class as string | undefined;
      if (!c || !DRIVABLE.has(c)) continue;
      const g = f.geometry;
      const lines = g.type === 'LineString' ? [g.coordinates] : g.type === 'MultiLineString' ? g.coordinates : [];
      for (const line of lines) {
        let prev: XY | null = null;
        for (const p of line) {
          const q = this.fromLngLat(p[0], p[1]);
          if (prev) {
            // keep segments with either end (or the midpoint) near the car
            const mx = (prev[0] + q[0]) / 2 - x, my = (prev[1] + q[1]) / 2 - y;
            const near = (dx: number, dy: number) => dx * dx + dy * dy < r2;
            if (near(prev[0] - x, prev[1] - y) || near(q[0] - x, q[1] - y) || near(mx, my)) {
              out.push(prev[0], prev[1], q[0], q[1]);
              cls.push(c);
            }
          }
          prev = q;
        }
      }
    }
    this.segs = Float64Array.from(out);
    this.cls = cls;
    this.at = [x, y];
    this.lastQuery = performance.now();
  }

  /**
   * The road the car is on, or null when it is off-road or crossing a road at an angle.
   * @param heading direction of travel, radians clockwise from north
   * @param k mercator metres per real metre here
   */
  find(x: number, y: number, heading: number, k: number, holdScale = 1, refresh = true): Snap | null {
    if (refresh) {
      const moved = Math.hypot(x - this.at[0], y - this.at[1]);
      if (moved > REQUERY_MOVE || performance.now() - this.lastQuery > REQUERY_MS) this.query(x, y);
    }
    const s = this.segs;
    let best: Snap | null = null;
    for (let i = 0, j = 0; i < s.length; i += 4, j++) {
      const ax = s[i], ay = s[i + 1], bx = s[i + 2], by = s[i + 3];
      const dx = bx - ax, dy = by - ay;
      const len2 = dx * dx + dy * dy;
      if (len2 < 1e-6) continue;
      let t = ((x - ax) * dx + (y - ay) * dy) / len2;
      t = Math.max(0, Math.min(1, t));
      const px = ax + t * dx, py = ay + t * dy;
      const dist = Math.hypot(x - px, y - py);
      if (dist > HOLD[this.cls[j]] * k * holdScale) continue;
      let dir = Math.atan2(dx, dy);
      if (Math.abs(wrapPi(dir - heading)) > Math.PI / 2) dir = wrapPi(dir + Math.PI); // two-way: pick the side we face
      if (Math.abs(wrapPi(dir - heading)) > MAX_ANGLE) continue;
      if (!best || dist < best.dist) best = { x: px, y: py, dir, dist, cls: this.cls[j] };
    }
    return best;
  }

  /**
   * Pure-pursuit target: the point on our road a little way ahead (further at speed), and the heading that aims
   * the car at it from where it is now. Steering towards it curves the car onto the road and round bends smoothly,
   * with no sideways sliding and no twitch at the corners of the road's polyline.
   * @param speed metres per second (sign ignored)
   */
  pursue(x: number, y: number, heading: number, k: number, speed: number): { dir: number; dist: number; cls: string } | null {
    const here = this.find(x, y, heading, k);
    if (!here) return null;
    const ahead = (7 + 0.55 * Math.abs(speed)) * k;
    // Walk ahead along the road in two hops so bends are followed rather than cut.
    let px = here.x, py = here.y, dir = here.dir;
    for (let hop = 0; hop < 2; hop++) {
      const lx = px + Math.sin(dir) * ahead * 0.5, ly = py + Math.cos(dir) * ahead * 0.5;
      const next = this.find(lx, ly, dir, k, 2.2, false);
      if (!next) { px = lx; py = ly; break; }
      px = next.x; py = next.y; dir = next.dir;
    }
    return { dir: Math.atan2(px - x, py - y), dist: here.dist, cls: here.cls };
  }
}
