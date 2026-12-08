import type { LngLat } from '../types';

const R = 6371008.8;
const rad = (d: number) => (d * Math.PI) / 180;
const deg = (r: number) => (r * 180) / Math.PI;

export function distance(a: LngLat, b: LngLat): number {
  const dLat = rad(b[1] - a[1]);
  const dLng = rad(b[0] - a[0]);
  const s =
    Math.sin(dLat / 2) ** 2 + Math.cos(rad(a[1])) * Math.cos(rad(b[1])) * Math.sin(dLng / 2) ** 2;
  return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
}

export function bearing(a: LngLat, b: LngLat): number {
  const y = Math.sin(rad(b[0] - a[0])) * Math.cos(rad(b[1]));
  const x =
    Math.cos(rad(a[1])) * Math.sin(rad(b[1])) -
    Math.sin(rad(a[1])) * Math.cos(rad(b[1])) * Math.cos(rad(b[0] - a[0]));
  return (deg(Math.atan2(y, x)) + 360) % 360;
}

export function cumulative(coords: LngLat[]): number[] {
  const out = [0];
  for (let i = 1; i < coords.length; i++) out.push(out[i - 1] + distance(coords[i - 1], coords[i]));
  return out;
}

export interface Snap {
  point: LngLat;
  /** Segment index: the point lies between coords[seg] and coords[seg + 1]. */
  seg: number;
  /** Distance along the line in meters. */
  along: number;
  /** Distance from the input point to the line in meters. */
  dist: number;
}

function projectOnSegment(a: LngLat, b: LngLat, p: LngLat) {
  // Local equirectangular projection centred on p. Accurate enough at street scale.
  const ky = (R * Math.PI) / 180;
  const kx = ky * Math.cos(rad(p[1]));
  const ax = (a[0] - p[0]) * kx;
  const ay = (a[1] - p[1]) * ky;
  const dx = (b[0] - p[0]) * kx - ax;
  const dy = (b[1] - p[1]) * ky - ay;
  const len2 = dx * dx + dy * dy;
  const t = len2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / len2)) : 0;
  const x = ax + t * dx;
  const y = ay + t * dy;
  return { t, dist: Math.hypot(x, y), point: [p[0] + x / kx, p[1] + y / ky] as LngLat };
}

/**
 * Snap a point to a polyline. `hint` is the last known segment index: searching
 * near it stops us jumping onto a parallel/overlapping part of the route.
 */
export function snapToLine(coords: LngLat[], cum: number[], p: LngLat, hint?: number | null): Snap {
  const n = coords.length;
  if (n < 2) return { point: coords[0] ?? p, seg: 0, along: 0, dist: coords[0] ? distance(coords[0], p) : 0 };

  const search = (lo: number, hi: number): Snap => {
    let best: Snap = { point: coords[lo], seg: lo, along: cum[lo], dist: Infinity };
    for (let i = lo; i < hi; i++) {
      const r = projectOnSegment(coords[i], coords[i + 1], p);
      if (r.dist < best.dist) {
        best = { point: r.point, seg: i, along: cum[i] + r.t * (cum[i + 1] - cum[i]), dist: r.dist };
      }
    }
    return best;
  };

  if (hint != null) {
    const s = search(Math.max(0, hint - 10), Math.min(n - 1, hint + 400));
    if (s.dist < 80) return s;
  }
  return search(0, n - 1);
}

/** Point at a given distance along a polyline (used by the drive simulator). */
export function pointAlong(coords: LngLat[], cum: number[], d: number): { point: LngLat; seg: number } {
  if (d <= 0) return { point: coords[0], seg: 0 };
  const total = cum[cum.length - 1];
  if (d >= total) return { point: coords[coords.length - 1], seg: Math.max(0, coords.length - 2) };
  let lo = 0;
  let hi = cum.length - 1;
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (cum[mid] <= d) lo = mid;
    else hi = mid;
  }
  const t = (d - cum[lo]) / (cum[hi] - cum[lo] || 1);
  const a = coords[lo];
  const b = coords[hi];
  return { point: [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t], seg: lo };
}

export function boundsOf(coords: LngLat[]): [[number, number], [number, number]] {
  let w = Infinity, s = Infinity, e = -Infinity, n = -Infinity;
  for (const [x, y] of coords) {
    if (x < w) w = x;
    if (x > e) e = x;
    if (y < s) s = y;
    if (y > n) n = y;
  }
  return [[w, s], [e, n]];
}
