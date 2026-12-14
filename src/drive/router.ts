// Turn-by-turn routing for the drive game. With the local GeoJSON basemap (the artifact build) it routes on the
// device: the road lines are joined into a graph at shared vertices and searched with A* by travel time. Without
// it (dev build on vector tiles) it asks OSRM. Either way the result is a Route in web-mercator metres with
// manoeuvres placed by distance along it, and a RouteTracker follows the car's progress along a route.
import type { Map as MLMap } from 'maplibre-gl';
import { OSRM_URL } from '../config';
import { roadGeoJSON } from './roadSnap';

export type XY = [number, number];
export type Turn =
  | 'depart'
  | 'straight'
  | 'slight-left'
  | 'left'
  | 'sharp-left'
  | 'slight-right'
  | 'right'
  | 'sharp-right'
  | 'uturn'
  | 'arrive';

export interface Step {
  /** real metres along the route where the manoeuvre happens */
  at: number;
  turn: Turn;
  /** turn angle, degrees, positive to the right */
  angle: number;
  /** the road taken (may be '') */
  name: string;
}

export interface Route {
  /** web-mercator metres */
  pts: XY[];
  /** real metres from the start to each point */
  cum: number[];
  length: number;
  /** seconds, at typical speeds */
  duration: number;
  steps: Step[];
  /** cruising speed per point's segment, m/s (for autopilot) */
  speed: number[];
}

const R = 6378137;
/** mercator metres per real metre at a mercator y */
const scaleAt = (y: number) => 1 / Math.cos(Math.atan(Math.sinh(y / R)));
const wrap180 = (a: number) => ((((a + 180) % 360) + 360) % 360) - 180;
const bearingDeg = (a: XY, b: XY) => (Math.atan2(b[0] - a[0], b[1] - a[1]) * 180) / Math.PI;

/** Typical speeds by road class, m/s. Service roads (parking lots, driveways) are slow so routes avoid them. */
export const CLASS_SPEED: Record<string, number> = { motorway: 27, trunk: 22, primary: 16, secondary: 14, tertiary: 12, minor: 10, service: 4 };
const MAX_SPEED = 27;
const UTURN_PENALTY = 25; // seconds, for starting off against the direction of travel

export function classifyTurn(angle: number): Turn {
  const a = Math.abs(angle);
  if (a < 25) return 'straight';
  if (a > 165) return 'uturn';
  const side = angle > 0 ? 'right' : 'left';
  if (a < 50) return `slight-${side}` as Turn;
  if (a < 130) return side;
  return `sharp-${side}` as Turn;
}

/* ------------------------------------ the graph ------------------------------------ */

interface Edge {
  a: number;
  b: number;
  pts: XY[];
  /** real metres from a to each point */
  cum: Float64Array;
  len: number;
  cls: string;
  name: string;
  /** drivable only from a to b (motorways are drawn in their direction of travel) */
  oneway: boolean;
}

interface Hit {
  e: number;
  /** real metres from the edge's a end */
  along: number;
  x: number;
  y: number;
  d: number;
}

class Heap {
  private k: number[] = [];
  private v: number[] = [];
  get size() {
    return this.k.length;
  }
  push(key: number, val: number) {
    const k = this.k, v = this.v;
    let i = k.length;
    k.push(key);
    v.push(val);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (k[p] <= key) break;
      k[i] = k[p];
      v[i] = v[p];
      i = p;
    }
    k[i] = key;
    v[i] = val;
  }
  pop(): [number, number] {
    const k = this.k, v = this.v;
    const top: [number, number] = [k[0], v[0]];
    const lk = k.pop()!, lv = v.pop()!;
    const n = k.length;
    if (n) {
      let i = 0;
      for (;;) {
        let c = 2 * i + 1;
        if (c >= n) break;
        if (c + 1 < n && k[c + 1] < k[c]) c++;
        if (k[c] >= lk) break;
        k[i] = k[c];
        v[i] = v[c];
        i = c;
      }
      k[i] = lk;
      v[i] = lv;
    }
    return top;
  }
}

const GCELL = 80; // mercator metres

export class RoadGraph {
  nodes: XY[] = [];
  adj: number[][] = [];
  edges: Edge[] = [];
  private grid = new Map<number, number[]>(); // cell → [edge, segment, …]

  static fromGeoJSON(fc: GeoJSON.FeatureCollection, fromLngLat: (lng: number, lat: number) => XY) {
    const g = new RoadGraph();
    const count = new Map<string, number>();
    const lines: { cls: string; name: string; coords: GeoJSON.Position[]; oneway: boolean }[] = [];
    // One-way roads: 1 = only in drawing order, -1 = only against it. Data without one-way info: motorways only.
    const hasOneway = fc.features.some((f) => f.properties?.oneway);
    for (const f of fc.features) {
      const cls = f.properties?.class;
      if (typeof cls !== 'string' || !(cls in CLASS_SPEED) || f.geometry?.type !== 'LineString') continue;
      const coords = f.geometry.coordinates;
      if (coords.length < 2) continue;
      const ow = Number(f.properties?.oneway) || 0;
      lines.push({ cls, name: (f.properties?.name as string) || '', coords: ow < 0 ? [...coords].reverse() : coords, oneway: hasOneway ? ow !== 0 : cls === 'motorway' });
      for (const p of coords) {
        const key = `${p[0]},${p[1]}`;
        count.set(key, (count.get(key) ?? 0) + 1);
      }
    }
    const nodeOf = new Map<string, number>();
    const node = (p: GeoJSON.Position, xy: XY) => {
      const key = `${p[0]},${p[1]}`;
      let id = nodeOf.get(key);
      if (id === undefined) {
        id = g.nodes.push(xy) - 1;
        g.adj.push([]);
        nodeOf.set(key, id);
      }
      return id;
    };
    for (const l of lines) {
      const xy = l.coords.map((p) => fromLngLat(p[0], p[1]));
      let start = 0;
      for (let i = 1; i < xy.length; i++) {
        const last = i === xy.length - 1;
        if (!last && (count.get(`${l.coords[i][0]},${l.coords[i][1]}`) ?? 0) < 2) continue;
        const pts = xy.slice(start, i + 1);
        const cum = new Float64Array(pts.length);
        for (let j = 1; j < pts.length; j++) {
          const [x0, y0] = pts[j - 1], [x1, y1] = pts[j];
          cum[j] = cum[j - 1] + Math.hypot(x1 - x0, y1 - y0) / scaleAt((y0 + y1) / 2);
        }
        const a = node(l.coords[start], pts[0]), b = node(l.coords[i], pts[pts.length - 1]);
        const e = g.edges.push({ a, b, pts, cum, len: cum[cum.length - 1], cls: l.cls, name: l.name, oneway: l.oneway }) - 1;
        g.adj[a].push(e);
        if (b !== a) g.adj[b].push(e);
        for (let s = 0; s < pts.length - 1; s++) {
          const [x0, y0] = pts[s], [x1, y1] = pts[s + 1];
          for (let cx = Math.floor(Math.min(x0, x1) / GCELL); cx <= Math.floor(Math.max(x0, x1) / GCELL); cx++) {
            for (let cy = Math.floor(Math.min(y0, y1) / GCELL); cy <= Math.floor(Math.max(y0, y1) / GCELL); cy++) {
              const ck = (cx + 1e6) * 2e6 + (cy + 1e6);
              let list = g.grid.get(ck);
              if (!list) g.grid.set(ck, (list = []));
              list.push(e, s);
            }
          }
        }
        start = i;
      }
    }
    return g;
  }

  /** Nearest drivable point; with a heading, roads running the same way win over slightly nearer cross streets. */
  nearest(x: number, y: number, heading?: number, avoidService = false): Hit | null {
    const k = scaleAt(y);
    let best: Hit | null = null, bestScore = Infinity;
    for (let r = 1; r <= 8 && !best; r *= 2) {
      const c0x = Math.floor(x / GCELL), c0y = Math.floor(y / GCELL);
      for (let cx = c0x - r; cx <= c0x + r; cx++) {
        for (let cy = c0y - r; cy <= c0y + r; cy++) {
          const list = this.grid.get((cx + 1e6) * 2e6 + (cy + 1e6));
          if (!list) continue;
          for (let i = 0; i < list.length; i += 2) {
            const e = this.edges[list[i]], s = list[i + 1];
            const [ax, ay] = e.pts[s], [bx, by] = e.pts[s + 1];
            const dx = bx - ax, dy = by - ay;
            const l2 = dx * dx + dy * dy || 1e-9;
            const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2));
            const px = ax + t * dx, py = ay + t * dy;
            const d = Math.hypot(x - px, y - py) / k;
            let score = d + (avoidService && e.cls === 'service' ? 25 : 0);
            if (heading !== undefined) {
              const off = Math.abs(Math.sin(Math.atan2(dx, dy) - heading)); // 0 when parallel either way
              score += off * 12;
            }
            if (score < bestScore) {
              bestScore = score;
              best = { e: list[i], along: e.cum[s] + t * (e.cum[s + 1] - e.cum[s]), x: px, y: py, d };
            }
          }
        }
      }
    }
    return best;
  }

  /**
   * Fastest route from a point (driving with `heading`, radians clockwise from north) to a point, by A* over
   * travel time. Starting off backwards costs a U-turn penalty.
   */
  route(from: XY, heading: number, to: XY): Route | null {
    const s = this.nearest(from[0], from[1], heading);
    const t = this.nearest(to[0], to[1], undefined, true);
    if (!s || !t) return null;
    const E = this.edges;
    const es = E[s.e], et = E[t.e];
    // Which way along the start edge points the way we are driving?
    const segDir = this.dirAt(es, s.along);
    const forwardIsAhead = Math.cos(segDir - heading) >= 0;
    const cost = (e: Edge, metres: number) => metres / CLASS_SPEED[e.cls];

    const n = this.nodes.length;
    const dist = new Float64Array(n).fill(Infinity);
    const prevEdge = new Int32Array(n).fill(-1); // edge used to reach the node (-2 = from the start point)
    const done = new Uint8Array(n);
    const heap = new Heap();
    const kTo = scaleAt(to[1]);
    const h = (i: number) => Math.hypot(this.nodes[i][0] - t.x, this.nodes[i][1] - t.y) / kTo / MAX_SPEED;
    const seed = (node: number, c: number) => {
      if (c < dist[node]) {
        dist[node] = c;
        prevEdge[node] = -2;
        heap.push(c + h(node), node);
      }
    };
    seed(es.b, cost(es, es.len - s.along) + (forwardIsAhead ? 0 : UTURN_PENALTY));
    if (!es.oneway) seed(es.a, cost(es, s.along) + (forwardIsAhead ? UTURN_PENALTY : 0));

    // Finishing: reach the target point from either end of its edge.
    let bestEnd = Infinity, endVia = -1;
    // Same edge, straight there.
    let direct = Infinity;
    if (s.e === t.e) {
      const fwd = t.along >= s.along;
      if (fwd || !es.oneway) direct = cost(es, Math.abs(t.along - s.along)) + (fwd === forwardIsAhead ? 0 : UTURN_PENALTY);
    }
    while (heap.size) {
      const [f, u] = heap.pop();
      if (done[u]) continue;
      if (f >= Math.min(bestEnd, direct)) break;
      done[u] = 1;
      if (u === et.a) {
        const c = dist[u] + cost(et, t.along);
        if (c < bestEnd) {
          bestEnd = c;
          endVia = u;
        }
      }
      if (u === et.b && !et.oneway) {
        const c = dist[u] + cost(et, et.len - t.along);
        if (c < bestEnd) {
          bestEnd = c;
          endVia = u;
        }
      }
      for (const ei of this.adj[u]) {
        const e = E[ei];
        let v: number;
        if (e.a === u) v = e.b;
        else if (!e.oneway) v = e.a;
        else continue;
        const c = dist[u] + cost(e, e.len);
        if (c < dist[v]) {
          dist[v] = c;
          prevEdge[v] = ei;
          heap.push(c + h(v), v);
        }
      }
    }

    // Assemble: a list of (edge, from along, to along) pieces.
    const pieces: { e: number; from: number; to: number }[] = [];
    let duration: number;
    if (direct <= bestEnd) {
      pieces.push({ e: s.e, from: s.along, to: t.along });
      duration = direct;
    } else {
      if (endVia < 0) return null;
      duration = bestEnd;
      pieces.push({ e: t.e, from: endVia === et.a ? 0 : et.len, to: t.along });
      let u = endVia;
      for (let guard = 0; guard < 100000; guard++) {
        const pe = prevEdge[u];
        if (pe === -2) break;
        if (pe < 0) return null;
        const e = E[pe];
        const from = e.a === u ? e.b : e.a;
        pieces.push({ e: pe, from: from === e.a ? 0 : e.len, to: u === e.a ? 0 : e.len });
        u = from;
      }
      pieces.push({ e: s.e, from: s.along, to: u === es.a ? 0 : es.len });
      pieces.reverse();
    }
    return this.build(pieces, duration, [s.x, s.y], [t.x, t.y]);
  }

  private dirAt(e: Edge, along: number) {
    let i = 0;
    while (i < e.pts.length - 2 && e.cum[i + 1] < along) i++;
    const [ax, ay] = e.pts[i], [bx, by] = e.pts[i + 1];
    return Math.atan2(bx - ax, by - ay);
  }

  /** Points of an edge between two distances along it (in either order), ends included. */
  private slice(e: Edge, from: number, to: number): XY[] {
    const at = (d: number): XY => {
      let i = 0;
      while (i < e.pts.length - 2 && e.cum[i + 1] < d) i++;
      const seg = e.cum[i + 1] - e.cum[i] || 1;
      const t = Math.max(0, Math.min(1, (d - e.cum[i]) / seg));
      return [e.pts[i][0] + t * (e.pts[i + 1][0] - e.pts[i][0]), e.pts[i][1] + t * (e.pts[i + 1][1] - e.pts[i][1])];
    };
    const lo = Math.min(from, to), hi = Math.max(from, to);
    const out: XY[] = [at(lo)];
    for (let i = 0; i < e.pts.length; i++) if (e.cum[i] > lo + 0.01 && e.cum[i] < hi - 0.01) out.push(e.pts[i]);
    out.push(at(hi));
    return from <= to ? out : out.reverse();
  }

  private build(pieces: { e: number; from: number; to: number }[], duration: number, start: XY, end: XY): Route {
    const pts: XY[] = [];
    const speed: number[] = [];
    const joins: { idx: number; piece: number }[] = [];
    pieces.forEach((p, i) => {
      const e = this.edges[p.e];
      const part = this.slice(e, p.from, p.to);
      if (i > 0) joins.push({ idx: pts.length - 1, piece: i });
      for (let j = pts.length ? 1 : 0; j < part.length; j++) {
        pts.push(part[j]);
        speed.push(CLASS_SPEED[e.cls]);
      }
    });
    if (!pts.length) {
      pts.push(start, end);
      speed.push(10, 10);
    }
    if (pts.length === 1) {
      pts.push(end);
      speed.push(10);
    }
    const cum = [0];
    for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]) / scaleAt((pts[i][1] + pts[i - 1][1]) / 2));
    const length = cum[cum.length - 1];

    // Manoeuvres: at each junction where there was a choice, by the angle between the way in and the way out.
    const steps: Step[] = [{ at: 0, turn: 'depart', angle: 0, name: this.edges[pieces[0].e].name }];
    const dirNear = (idx: number, sign: 1 | -1) => {
      // bearing over roughly 12 m before (sign -1) or after (+1) a point
      let j = idx;
      while (j + sign >= 0 && j + sign < pts.length && Math.abs(cum[j] - cum[idx]) < 12) j += sign;
      return sign < 0 ? bearingDeg(pts[j], pts[idx]) : bearingDeg(pts[idx], pts[j]);
    };
    for (const jn of joins) {
      const ePrev = this.edges[pieces[jn.piece - 1].e], eNext = this.edges[pieces[jn.piece].e];
      const nodeId = pieces[jn.piece].from === 0 ? eNext.a : eNext.b;
      const degree = this.adj[nodeId]?.length ?? 2;
      const angle = wrap180(dirNear(jn.idx, 1) - dirNear(jn.idx, -1));
      const turn = classifyTurn(angle);
      const renamed = !!eNext.name && eNext.name !== ePrev.name;
      if (degree < 3 && !(turn === 'uturn')) {
        // no choice here: only mention a change of road name
        if (!renamed || turn !== 'straight') continue;
      }
      if (turn === 'straight' && !renamed) continue;
      // same road continuing through a bend at a junction: no instruction
      if (eNext.name && eNext.name === ePrev.name && (turn === 'slight-left' || turn === 'slight-right')) continue;
      // a junction right at the start: you are already on the next road, so just depart along it
      if (cum[jn.idx] < 10 && steps.length === 1) {
        steps[0].name = eNext.name;
        continue;
      }
      steps.push({ at: cum[jn.idx], turn, angle, name: eNext.name });
    }
    steps.push({ at: length, turn: 'arrive', angle: 0, name: '' });
    return { pts, cum, length, duration, steps, speed };
  }
}

/* -------------------------------------- router -------------------------------------- */

export class Router {
  private graph: RoadGraph | null = null;
  private loading: Promise<RoadGraph | null> | null = null;
  private map: MLMap;
  private fromLngLat: (lng: number, lat: number) => XY;
  private toLngLat: (x: number, y: number) => [number, number];
  /** 'local' once the on-device graph is ready, 'osrm' if there is no local road data */
  mode: 'pending' | 'local' | 'osrm' = 'pending';

  constructor(map: MLMap, fromLngLat: (lng: number, lat: number) => XY, toLngLat: (x: number, y: number) => [number, number]) {
    this.map = map;
    this.fromLngLat = fromLngLat;
    this.toLngLat = toLngLat;
  }

  /** Start loading the road graph (routing waits for it anyway). */
  ready() {
    if (!this.loading) {
      this.loading = roadGeoJSON(this.map).then((fc) => {
        if (fc) {
          const t0 = performance.now();
          this.graph = RoadGraph.fromGeoJSON(fc, this.fromLngLat);
          this.mode = 'local';
          console.info(`road graph: ${this.graph.nodes.length} nodes, ${this.graph.edges.length} edges in ${Math.round(performance.now() - t0)} ms`);
        } else this.mode = 'osrm';
        return this.graph;
      });
    }
    return this.loading;
  }

  async route(from: XY, heading: number, to: XY): Promise<Route | null> {
    const g = await this.ready();
    if (g) return g.route(from, heading, to);
    return this.osrm(from, heading, to);
  }

  private async osrm(from: XY, heading: number, to: XY): Promise<Route | null> {
    const a = this.toLngLat(from[0], from[1]), b = this.toLngLat(to[0], to[1]);
    const bearing = Math.round(((heading * 180) / Math.PI + 360) % 360);
    const url = `${OSRM_URL}/route/v1/driving/${a[0]},${a[1]};${b[0]},${b[1]}?overview=full&geometries=geojson&steps=true&bearings=${bearing},60;`;
    try {
      const res = await fetch(url);
      if (!res.ok) return null;
      const j = await res.json();
      const r = j.routes?.[0];
      if (!r) return null;
      const pts: XY[] = (r.geometry.coordinates as [number, number][]).map((p) => this.fromLngLat(p[0], p[1]));
      const cum = [0];
      for (let i = 1; i < pts.length; i++) cum.push(cum[i - 1] + Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]) / scaleAt(pts[i][1]));
      const length = cum[cum.length - 1];
      const steps: Step[] = [];
      let at = 0;
      for (const leg of r.legs) {
        for (const st of leg.steps) {
          const m = st.maneuver;
          const angle = wrap180((m.bearing_after ?? 0) - (m.bearing_before ?? 0));
          const turn: Turn = m.type === 'depart' ? 'depart' : m.type === 'arrive' ? 'arrive' : classifyTurn(angle);
          steps.push({ at: Math.min(length, at * (length / (r.distance || 1))), turn, angle, name: st.name || '' });
          at += st.distance;
        }
      }
      return { pts, cum, length, duration: r.duration, steps, speed: pts.map(() => 13) };
    } catch {
      return null;
    }
  }
}

/* ----------------------------------- following one ----------------------------------- */

export interface Progress {
  /** real metres along the route */
  along: number;
  /** real metres from the route */
  off: number;
  /** route bearing here, radians */
  dir: number;
  next: Step;
  /** the manoeuvre after next, if close behind it */
  then: Step | null;
  toNext: number;
  remaining: number;
  /** seconds */
  eta: number;
}

export class RouteTracker {
  route: Route;
  private idx = 0;
  private avgSpeed: number;

  constructor(route: Route) {
    this.route = route;
    this.avgSpeed = route.length / Math.max(1, route.duration);
  }

  /** Where the car is along the route. Searches forward from the last match so loops in the route don't confuse it. */
  update(x: number, y: number): Progress {
    const { pts, cum, steps } = this.route;
    const k = scaleAt(y);
    let best = this.idx, bestD = Infinity, bestT = 0;
    const lo = Math.max(0, this.idx - 3), hi = Math.min(pts.length - 2, this.idx + 60);
    for (let i = lo; i <= hi; i++) {
      const [ax, ay] = pts[i], [bx, by] = pts[i + 1];
      const dx = bx - ax, dy = by - ay;
      const l2 = dx * dx + dy * dy || 1e-9;
      const t = Math.max(0, Math.min(1, ((x - ax) * dx + (y - ay) * dy) / l2));
      const d = Math.hypot(x - (ax + t * dx), y - (ay + t * dy));
      if (d < bestD - 1e-6) {
        bestD = d;
        best = i;
        bestT = t;
      }
    }
    this.idx = best;
    const along = cum[best] + bestT * (cum[best + 1] - cum[best]);
    const [ax, ay] = pts[best], [bx, by] = pts[best + 1];
    const ni = steps.findIndex((s) => s.at > along + 1 && s.turn !== 'depart');
    const next = steps[ni >= 0 ? ni : steps.length - 1];
    const after = ni >= 0 ? steps[ni + 1] : undefined;
    const remaining = Math.max(0, this.route.length - along);
    return {
      along,
      off: bestD / k,
      dir: Math.atan2(bx - ax, by - ay),
      next,
      then: after && after.at - next.at < 150 ? after : null,
      toNext: Math.max(0, next.at - along),
      remaining,
      eta: remaining / this.avgSpeed,
    };
  }

  /** The point a distance along the route (clamped to its end). */
  pointAt(along: number): XY {
    const { pts, cum } = this.route;
    if (along >= cum[cum.length - 1]) return pts[pts.length - 1];
    let i = Math.max(0, Math.min(this.idx, pts.length - 2));
    while (i > 0 && cum[i] > along) i--;
    while (i < pts.length - 2 && cum[i + 1] < along) i++;
    const t = Math.max(0, Math.min(1, (along - cum[i]) / (cum[i + 1] - cum[i] || 1)));
    return [pts[i][0] + t * (pts[i + 1][0] - pts[i][0]), pts[i][1] + t * (pts[i + 1][1] - pts[i][1])];
  }

  /** Remaining route from the car on, as lng/lat for drawing. */
  remainingLine(x: number, y: number, toLngLat: (x: number, y: number) => [number, number]): [number, number][] {
    const out: [number, number][] = [toLngLat(x, y)];
    for (let i = this.idx + 1; i < this.route.pts.length; i++) out.push(toLngLat(...this.route.pts[i]));
    return out;
  }

  /** Speed a careful driver would do here: road speed, slowing for the turns ahead and stopping at the end. */
  targetSpeed(along: number) {
    const { steps, speed, cum } = this.route;
    let i = this.idx;
    while (i < cum.length - 2 && cum[i + 1] < along) i++;
    let v = Math.min(speed[i + 1] ?? 13, 25);
    const decel = 2.5;
    for (const s of steps) {
      if (s.at <= along || s.at - along > 300) continue;
      const a = Math.abs(s.angle);
      const vTurn = s.turn === 'arrive' ? 0 : s.turn === 'uturn' ? 3 : a > 60 ? 6 : a > 30 ? 9 : Infinity;
      if (vTurn < Infinity) v = Math.min(v, Math.sqrt(vTurn * vTurn + 2 * decel * (s.at - along)));
    }
    return v;
  }
}
