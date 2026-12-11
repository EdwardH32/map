// Lightweight index of detailed town models (no three.js here, so it costs nothing to load).

export interface TownIndexEntry {
  slug: string;
  name: string;
  file: string;
  origin3857: [number, number];
  /** lon/lat bounds of the modelled area (town + buffer ring) */
  bounds: [number, number, number, number];
  /** Simplified town polygon (lon/lat): while it's on screen the generic buildings are hidden. */
  town: { type: 'Polygon'; coordinates: number[][][] };
  buildings: number;
  /** optional sidecar with a street address per building (same order as the model) */
  addresses?: string;
}

export async function loadTownIndex(): Promise<TownIndexEntry[]> {
  try {
    const res = await fetch(`${import.meta.env.BASE_URL}models/index.json`);
    if (!res.ok) return [];
    return (await res.json()).towns ?? [];
  } catch {
    return [];
  }
}

export function boundsOverlap(entry: TownIndexEntry, w: number, s: number, e: number, n: number) {
  const [bw, bs, be, bn] = entry.bounds;
  return !(e < bw || w > be || n < bs || s > bn);
}

/** Does the lon/lat rectangle overlap the town polygon itself? */
export function viewOverlapsTown(entry: TownIndexEntry, w: number, s: number, e: number, n: number): boolean {
  if (!boundsOverlap(entry, w, s, e, n)) return false;
  const ring = entry.town.coordinates[0];
  for (const [x, y] of ring) if (x >= w && x <= e && y >= s && y <= n) return true;
  const inside = (px: number, py: number) => {
    let c = false;
    for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const [xi, yi] = ring[i];
      const [xj, yj] = ring[j];
      if (yi > py !== yj > py && px < ((xj - xi) * (py - yi)) / (yj - yi) + xi) c = !c;
    }
    return c;
  };
  return inside(w, s) || inside(w, n) || inside(e, s) || inside(e, n) || inside((w + e) / 2, (s + n) / 2);
}
