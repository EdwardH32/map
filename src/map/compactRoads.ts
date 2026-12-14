// Compact road file for the local (offline) basemap. GeoJSON spends most of its bytes on boilerplate, so roads ship
// as integer, delta-coded lines and are rebuilt into GeoJSON in the browser:
//   { cls: string[], names: string[], roads: [clsIndex, nameIndex | -1, oneway (1, -1, 0), x0, y0, dx1, dy1, …][] }
// with coordinates in 1e-5 degrees. Decoding gives identical numbers for identical vertices, so junctions survive.
import type { GeoJSONSource, Map as MLMap } from 'maplibre-gl';

interface Compact {
  cls: string[];
  names: string[];
  roads: number[][];
}

export function decodeRoads(c: Compact): GeoJSON.FeatureCollection<GeoJSON.LineString> {
  const features: GeoJSON.Feature<GeoJSON.LineString>[] = new Array(c.roads.length);
  c.roads.forEach((r, i) => {
    const coords: number[][] = [];
    let x = 0, y = 0;
    for (let j = 3; j < r.length; j += 2) {
      x += r[j];
      y += r[j + 1];
      coords.push([x / 1e5, y / 1e5]);
    }
    const properties: Record<string, string | number> = { class: c.cls[r[0]] };
    if (r[1] >= 0) properties.name = c.names[r[1]];
    if (r[2]) properties.oneway = r[2];
    features[i] = { type: 'Feature', properties, geometry: { type: 'LineString', coordinates: coords } };
  });
  return { type: 'FeatureCollection', features };
}

const cache = new Map<string, Promise<GeoJSON.FeatureCollection | null>>();

export function loadRoads(url: string) {
  let p = cache.get(url);
  if (!p) {
    p = fetch(url)
      .then((r) => (r.ok ? r.json() : null))
      .then((j: Compact | null) => (j ? decodeRoads(j) : null))
      .catch(() => null);
    cache.set(url, p);
  }
  return p;
}

/** Fill the style's empty 'transportation' source with the decoded roads, now and after every style reload. */
export function attachRoads(map: MLMap, url: string) {
  const p = loadRoads(url);
  const apply = () => {
    void p.then((fc) => {
      const src = map.getSource('transportation') as GeoJSONSource | undefined;
      if (fc && src) src.setData(fc);
    });
  };
  map.on('style.load', apply);
  if (map.loaded() || map.getStyle()) apply();
  return p;
}
