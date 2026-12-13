// Road styling modelled on how Waze's map skins work (skin_structure + skin_values, Lua, in the Android app):
//  - one small base palette per theme; every shade is derived from it with HSV lighten/darken
//  - each road category has a stack of zoom stops: line thickness, border width, and which shade to use
//    ("strong" close in, "medium" mid, "light" far out)
//  - borders exist only when zoomed in, minor roads fade out early, freeways stay to continent scale.
// Waze zooms are a scale value (bigger = further out). We map them to MapLibre zoom with
// z = log2(472568 / W), i.e. W ≈ 8 × metres per CSS pixel at Fairfield's latitude (an estimate).
import type { ExpressionSpecification } from 'maplibre-gl';

/* ------------------------------ HSV colour helpers (same maths as the skin's color.* library) --- */

type HSV = [number, number, number];
function hexToHsv(hex: string): HSV {
  const n = parseInt(hex.slice(1, 7), 16);
  const r = ((n >> 16) & 255) / 255, g = ((n >> 8) & 255) / 255, b = (n & 255) / 255;
  const max = Math.max(r, g, b), min = Math.min(r, g, b), d = max - min;
  let h = 0;
  if (d) h = max === r ? (((g - b) / d) % 6 + 6) % 6 / 6 : max === g ? ((b - r) / d + 2) / 6 : ((r - g) / d + 4) / 6;
  return [h, max ? d / max : 0, max];
}
function hsvToHex([h, s, v]: HSV): string {
  const c = v * s, hh = h * 6, x = c * (1 - Math.abs((hh % 2) - 1)), m = v - c;
  const [r, g, b] = hh < 1 ? [c, x, 0] : hh < 2 ? [x, c, 0] : hh < 3 ? [0, c, x] : hh < 4 ? [0, x, c] : hh < 5 ? [x, 0, c] : [c, 0, x];
  return '#' + [r, g, b].map((k) => Math.round((k + m) * 255).toString(16).padStart(2, '0')).join('');
}
const clamp1 = (v: number) => Math.max(0, Math.min(1, v));
const mod = (f: (c: HSV) => HSV) => (hex: string) => hsvToHex(f(hexToHsv(hex)));
export const lighten = (a: number, hex: string) => mod(([h, s, v]) => [h, s, clamp1(v + a)])(hex);
export const darken = (a: number, hex: string) => mod(([h, s, v]) => [h, s, clamp1(v - a)])(hex);
export const desaturate = (a: number, hex: string) => mod(([h, s, v]) => [h, clamp1(s - a), v])(hex);
export const shiftHue = (a: number, hex: string) => mod(([h, s, v]) => [(((h + a) % 1) + 1) % 1, s, v])(hex);

/* ------------------------------ base palettes ------------------------------------------------- */

export interface SkinPalette {
  background: string;
  cities: string;
  stations: string;
  parkingLots: string;
  parks: string;
  water: string;
  labels: string;
  labelsStrong: string;
  labelsHalo: string;
  labelCities: string;
  labelWater: string;
  labelVegetation: string;
  freeways: string;
  primary: string;
  secondary: string;
  highways: string;
  street: string;
  private: string;
  alleys: string;
  ramps: string;
  railroads: string;
  pedestrian: string;
  navigation: string;
}

export const SKINS: Record<'night' | 'day', SkinPalette> = {
  night: {
    background: '#272e3a',
    cities: '#2b3a4d',
    stations: '#2e3e53',
    parkingLots: '#2b3a4d',
    parks: '#256950',
    water: '#24467a',
    labels: '#cadadc',
    labelsStrong: '#d2e2e4',
    labelsHalo: 'rgba(9, 20, 33, 0.75)',
    labelCities: '#b9c5d3',
    labelWater: '#80ddff',
    labelVegetation: '#7cda98',
    freeways: '#799aba',
    primary: '#54718c',
    secondary: '#3f5871',
    highways: '#3f5871',
    street: '#3f5871',
    private: '#3f5871',
    alleys: '#293e52',
    ramps: '#54718c',
    railroads: '#455b70',
    pedestrian: '#293e52',
    navigation: '#2dddff',
  },
  day: {
    background: '#fafcfa',
    cities: '#f9f8f4',
    stations: '#e1e4e5',
    parkingLots: '#eaeced',
    parks: '#bef2c9',
    water: '#9ee4ff',
    labels: '#787878',
    labelsStrong: '#565c61',
    labelsHalo: '#ffffff',
    labelCities: '#3d4b52',
    labelWater: '#1360a7',
    labelVegetation: '#118742',
    freeways: '#8d949b',
    primary: '#a6adb3',
    secondary: '#c6cbcf',
    highways: '#babfc4',
    street: '#d2d7db',
    private: '#dadfe2',
    alleys: '#d2d9e1',
    ramps: '#a6adb3',
    railroads: '#d2cecc',
    pedestrian: '#d2d9e1',
    navigation: '#1ebbff',
  },
};

/* ------------------------------ road categories ----------------------------------------------- */

/** Waze scale value → MapLibre zoom. */
export const wz = (w: number) => Math.log2(472568 / w);
/** The closest Waze zoom ("MinZoom"); we keep growing a little past it because our map zooms in further. */
const Z_MIN = 17;
const Z_CLOSE = 19.5;
const CLOSE_GROW = 1.55;

/** OpenMapTiles class (plus 'ramp') → Waze category. */
export type SkinRoad = 'motorway' | 'trunk' | 'primary' | 'secondary' | 'tertiary' | 'minor' | 'service' | 'ramp';

interface Stop { w: number | 'min'; t?: number; b?: number }
// [thickness px, border px] stacks, transcribed from the skin's structure file.
const STOPS: Record<SkinRoad, Stop[]> = {
  motorway: [{ w: 'min', t: 22, b: 2 }, { w: 20, t: 10 }, { w: 30, t: 6 }, { w: 60, b: 0 }, { w: 80, t: 4 }, { w: 300, t: 3 }, { w: 4000, t: 2.5 }],
  trunk: [{ w: 'min', t: 19, b: 2 }, { w: 30, t: 5, b: 1.5 }, { w: 150, t: 3, b: 1 }, { w: 600, t: 2.5 }, { w: 3000, t: 2.3 }, { w: 5000, t: 2 }, { w: 7000, t: 1 }],
  primary: [{ w: 'min', t: 16, b: 1 }, { w: 30, t: 4 }, { w: 300, t: 2.5, b: 0 }, { w: 400, t: 2 }, { w: 5000, t: 1 }],
  secondary: [{ w: 'min', t: 16, b: 1 }, { w: 20, t: 5 }, { w: 40, t: 4 }, { w: 60, b: 0 }, { w: 80, t: 3 }, { w: 150, t: 2 }, { w: 250, t: 2 }, { w: 320, t: 0 }],
  tertiary: [{ w: 'min', t: 16, b: 1 }, { w: 20, t: 5 }, { w: 40, t: 4 }, { w: 60, b: 0 }, { w: 80, t: 3 }, { w: 150, t: 2 }, { w: 250, t: 2 }, { w: 320, t: 0 }],
  minor: [{ w: 'min', t: 14, b: 1 }, { w: 20, t: 4, b: 0.5 }, { w: 40, t: 3, b: 0 }, { w: 60, t: 2 }, { w: 80, t: 0 }],
  service: [{ w: 'min', t: 10, b: 1 }, { w: 20, t: 4, b: 0 }, { w: 55, t: 0 }],
  ramp: [{ w: 'min', t: 14, b: 2 }, { w: 20, t: 5, b: 1 }, { w: 80, t: 3 }, { w: 300, t: 2, b: 0 }, { w: 600, t: 0 }],
};

/** Resolve a stack into (zoom, thickness, border) points, sorted by zoom, values carried forward like the skin does. */
function resolve(stops: Stop[]) {
  let t = 0, b = 0;
  const pts: { z: number; t: number; b: number }[] = [];
  for (const s of stops) {
    if (s.t !== undefined) t = s.t;
    if (s.b !== undefined) b = s.b;
    pts.push({ z: s.w === 'min' ? Z_MIN : wz(s.w), t, b });
  }
  const close = pts[0];
  pts.unshift({ z: Z_CLOSE, t: close.t * CLOSE_GROW, b: close.b * CLOSE_GROW });
  return pts.sort((a, c) => a.z - c.z);
}
const RESOLVED = Object.fromEntries(Object.entries(STOPS).map(([k, v]) => [k, resolve(v)])) as Record<SkinRoad, ReturnType<typeof resolve>>;

function sample(cls: SkinRoad, z: number, key: 't' | 'b') {
  const p = RESOLVED[cls];
  if (z <= p[0].z) return p[0][key];
  for (let i = 1; i < p.length; i++) {
    if (z <= p[i].z) {
      const f = (z - p[i - 1].z) / (p[i].z - p[i - 1].z);
      return p[i - 1][key] + f * (p[i][key] - p[i - 1][key]);
    }
  }
  return p[p.length - 1][key];
}

const SAMPLE_Z = [5, 6, 7, 8, 9, 10, 10.5, 11, 11.5, 12, 12.5, 13, 13.5, 14, 14.5, 15, 16, 17, 18, 19.5];
const CLASSES = Object.keys(STOPS) as SkinRoad[];

/** Line width (fill, or fill + both borders for the casing) per class, as a zoom interpolation. */
export function skinWidth(cls: ExpressionSpecification, casing: boolean): ExpressionSpecification {
  const stops: unknown[] = [];
  for (const z of SAMPLE_Z) {
    const m: unknown[] = ['match', cls];
    for (const c of CLASSES) {
      const t = sample(c, z, 't');
      m.push(c, +(t > 0 ? t + (casing ? 2 * sample(c, z, 'b') : 0) : 0).toFixed(2));
    }
    m.push(0);
    stops.push(z, m);
  }
  return ['interpolate', ['linear'], ['zoom'], ...stops] as ExpressionSpecification;
}

/** Fill and border colours per class and shade, derived from the base palette as the skin's values file does. */
export function skinRoadColors(p: SkinPalette, night: boolean) {
  const base: Record<SkinRoad, string> = {
    motorway: p.freeways, trunk: p.primary, primary: p.secondary, secondary: p.highways, tertiary: p.highways,
    minor: p.street, service: p.alleys, ramp: p.ramps,
  };
  // Medium shade: a touch lighter, used from mid zoom outward.
  const medium = (c: SkinRoad) => lighten(c === 'motorway' && !night ? 0.1 : 0.05, base[c]);
  const stroke = (c: SkinRoad) =>
    c === 'minor' || c === 'service' ? p.background : c === 'ramp' ? shiftHue(0.05, darken(0.05, base[c])) : darken(0.1, base[c]);
  return { strong: base, medium: Object.fromEntries(CLASSES.map((c) => [c, medium(c)])) as Record<SkinRoad, string>, stroke: Object.fromEntries(CLASSES.map((c) => [c, stroke(c)])) as Record<SkinRoad, string> };
}

export const SKIN_CLASSES = CLASSES;
