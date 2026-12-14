// Custom basemap: chunky roads, bold colors, few labels. Built on OpenMapTiles-schema
// vector tiles (OpenFreeMap by default). Themes: night (default) and day follow how Waze's own map skins
// are built (see wazeSkin.ts); google is a Google-Maps-like dark look.
import type {
  DataDrivenPropertyValueSpecification,
  ExpressionSpecification,
  FilterSpecification,
  LayerSpecification,
  StyleSpecification,
} from 'maplibre-gl';

import { SKINS, skinRoadColors, skinWidth } from './wazeSkin';

export type Theme = 'night' | 'day' | 'google';
const isDark = (t: Theme) => t !== 'day';

const TILES = import.meta.env.VITE_VECTOR_TILES || 'https://tiles.openfreemap.org/planet';
/** Local GeoJSON basemap (folder with transportation.geojson + water.geojson) for sandboxed/offline builds. */
const BASEMAP = import.meta.env.VITE_BASEMAP_GEOJSON;
/** URL of the compact road file of the local basemap, or '' when the basemap is vector tiles. */
export const basemapRoadsUrl = () => (BASEMAP ? `${pageRelative(BASEMAP.replace(/\/?$/, '/'))}roads.json` : '');
const pageRelative = (u: string) => (/^[a-z]+:|^\//i.test(u) ? u : location.href.replace(/[#?].*$/, '').replace(/[^/]*$/, '') + u);

/** VITE_VECTOR_TILES may be a TileJSON URL or a {z}/{x}/{y} template, absolute or relative to the page. */
function vectorSource() {
  const abs = pageRelative(TILES);
  return TILES.includes('{z}')
    ? { type: 'vector' as const, tiles: [abs], minzoom: 0, maxzoom: 14 }
    : { type: 'vector' as const, url: abs };
}
const GLYPHS = import.meta.env.VITE_GLYPHS || 'https://tiles.openfreemap.org/fonts/{fontstack}/{range}.pbf';
const FONT = ['Noto Sans Regular'];
const FONT_BOLD = ['Noto Sans Bold'];
const FONT_ITALIC = ['Noto Sans Italic'];
export const BUILDINGS_3D_MINZOOM = 15;

interface Palette {
  land: string;
  residential: string;
  industrial: string;
  park: string;
  wood: string;
  sand: string;
  water: string;
  waterLine: string;
  building: string;
  buildingLine: string;
  /** 3D buildings, soft "cartoon" look */
  wall: string;
  roof: string;
  shadow: string;
  boundary: string;
  rail: string;
  path: string;
  casing: string;
  bridgeCasing: string;
  motorway: string;
  motorwayCasing: string;
  trunk: string;
  primary: string;
  primaryCasing: string;
  secondary: string;
  tertiary: string;
  minor: string;
  service: string;
  label: string;
  labelHalo: string;
  labelMuted: string;
  waterLabel: string;
  shieldText: string;
}

const PALETTES: Record<Theme, Palette> = {
  // Muted blue-grey night map in the spirit of Google Maps' dark mode: thin grey roads, no loud colours.
  google: {
    land: '#212836',
    residential: '#232a38',
    industrial: '#252c3a',
    park: '#1d3330',
    wood: '#1c302d',
    sand: '#2c2f36',
    water: '#142037',
    waterLine: '#1b2b45',
    building: '#2b3341',
    buildingLine: '#333c4b',
    wall: '#3b4352',
    roof: '#4f5869',
    shadow: '#10141c',
    boundary: '#5c6678',
    rail: '#3a4252',
    path: '#465063',
    casing: '#1b212c',
    bridgeCasing: '#12161e',
    motorway: '#8a95aa',
    motorwayCasing: '#2a303b',
    trunk: '#78839a',
    primary: '#6b7588',
    primaryCasing: '#262c37',
    secondary: '#5f697b',
    tertiary: '#566072',
    minor: '#4c5667',
    service: '#424b5b',
    label: '#c3c9d3',
    labelHalo: '#212836',
    labelMuted: '#8b93a1',
    waterLabel: '#5f7a9c',
    shieldText: '#111720',
  },
  night: {
    land: '#272e3a',
    residential: '#2b3a4d',
    industrial: '#2e3e53',
    park: '#256950',
    wood: '#272e3a',
    sand: '#2e333d',
    water: '#24467a',
    waterLine: '#24467a',
    building: '#303d4f',
    buildingLine: '#36455a',
    wall: '#3d4a5e',
    roof: '#4d5c73',
    shadow: '#0b0e15',
    boundary: '#55607a',
    rail: '#455b70',
    path: '#293e52',
    casing: '#272e3a',
    bridgeCasing: '#1b2029',
    motorway: '#799aba',
    motorwayCasing: '#6b3c12',
    trunk: '#f4b259',
    primary: '#e9c95c',
    primaryCasing: '#5c4c18',
    secondary: '#8f9ab0',
    tertiary: '#727e96',
    minor: '#535e75',
    service: '#434c60',
    label: '#cadadc',
    labelHalo: 'rgba(9, 20, 33, 0.75)',
    labelMuted: '#b9c5d3',
    waterLabel: '#80ddff',
    shieldText: '#0e1a26',
  },
  day: {
    land: '#fafcfa',
    residential: '#f9f8f4',
    industrial: '#e1e4e5',
    park: '#bef2c9',
    wood: '#fafcfa',
    sand: '#f1e6c8',
    water: '#9ee4ff',
    waterLine: '#9ee4ff',
    building: '#eceeef',
    buildingLine: '#dfe2e4',
    wall: '#eef0f4',
    roof: '#f7f8fa',
    shadow: '#7d7466',
    boundary: '#a99fb8',
    rail: '#d2cecc',
    path: '#d2d9e1',
    casing: '#fafcfa',
    bridgeCasing: '#b9b09c',
    motorway: '#8d949b',
    motorwayCasing: '#d9862b',
    trunk: '#ffc25e',
    primary: '#ffe07a',
    primaryCasing: '#d5b146',
    secondary: '#ffffff',
    tertiary: '#ffffff',
    minor: '#ffffff',
    service: '#fbf9f4',
    label: '#565c61',
    labelHalo: '#ffffff',
    labelMuted: '#787878',
    waterLabel: '#1360a7',
    shieldText: '#ffffff',
  },
};

const name: ExpressionSpecification = [
  'coalesce',
  ['get', 'name:latin'],
  ['get', 'name_en'],
  ['get', 'name'],
];

type RoadClass = 'motorway' | 'trunk' | 'primary' | 'secondary' | 'tertiary' | 'minor' | 'service';

// Road widths (px) at zoom 5, 10, 14, 18. Chunky on purpose.
const ZOOMS = [5, 10, 14, 18] as const;
const WIDTHS: Record<RoadClass, number[]> = {
  motorway: [0.8, 2.6, 8, 30],
  trunk: [0.6, 2.2, 7, 26],
  primary: [0.3, 1.8, 6.5, 24],
  secondary: [0, 1.2, 5.5, 21],
  tertiary: [0, 0.8, 4.8, 19],
  minor: [0, 0.3, 3, 15],
  service: [0, 0, 1.4, 9],
};
const CASING_EXTRA = [0.4, 1, 2.6, 5];

const roadClass: ExpressionSpecification = [
  'match',
  ['get', 'class'],
  ['motorway'], 'motorway',
  ['trunk'], 'trunk',
  ['primary'], 'primary',
  ['secondary'], 'secondary',
  ['tertiary'], 'tertiary',
  ['minor'], 'minor',
  'service',
];

function widthExpr(extra = false, scale = 1): DataDrivenPropertyValueSpecification<number> {
  const stops: (number | ExpressionSpecification)[] = [];
  ZOOMS.forEach((z, i) => {
    const byClass: unknown[] = ['match', roadClass];
    for (const [cls, w] of Object.entries(WIDTHS)) {
      byClass.push(cls, scale * (w[i] + (extra && w[i] > 0 ? CASING_EXTRA[i] * (scale < 1 ? 0.4 : 1) : 0)));
    }
    byClass.push(0);
    stops.push(z, byClass as ExpressionSpecification);
  });
  return ['interpolate', ['exponential', 1.5], ['zoom'], ...stops] as ExpressionSpecification;
}

const ROAD_FILTER: ExpressionSpecification = [
  'match',
  ['get', 'class'],
  ['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'minor', 'service', 'track'],
  true,
  false,
];

const sortKey: ExpressionSpecification = [
  'match', roadClass,
  'motorway', 7, 'trunk', 6, 'primary', 5, 'secondary', 4, 'tertiary', 3, 'minor', 2, 1,
];

/** Height that animates from 0 at the 3D min zoom to full one zoom level later. */
function grow(h: ExpressionSpecification): ExpressionSpecification {
  return ['interpolate', ['linear'], ['zoom'], BUILDINGS_3D_MINZOOM, 0, BUILDINGS_3D_MINZOOM + 1, h];
}

export function buildStyle(theme: Theme): StyleSpecification {
  const c = PALETTES[theme];
  const dark = isDark(theme);
  /** Google-style maps draw thinner roads than the chunky Waze look. */
  const roadScale = theme === 'google' ? 0.78 : 1;

  const fillColor: ExpressionSpecification = [
    'match', roadClass,
    'motorway', c.motorway,
    'trunk', c.trunk,
    'primary', c.primary,
    'secondary', c.secondary,
    'tertiary', c.tertiary,
    'minor', c.minor,
    c.service,
  ];
  const casingColor = (bridge: boolean): ExpressionSpecification => [
    'match', roadClass,
    'motorway', c.motorwayCasing,
    'trunk', c.motorwayCasing,
    'primary', c.primaryCasing,
    bridge ? c.bridgeCasing : c.casing,
  ];

  // Waze-skin themes: per-class zoom stacks for width and border, strong shade close in, medium further out.
  const skin = theme === 'google' ? null : skinRoadColors(SKINS[theme], theme === 'night');
  const skinClass: ExpressionSpecification = ['case', ['==', ['get', 'ramp'], 1], 'ramp', roadClass];
  const byClass = (cols: Record<string, string>): ExpressionSpecification =>
    ['match', skinClass, ...Object.entries(cols).flat(), cols.service] as unknown as ExpressionSpecification;

  const roadLayers = (kind: 'road' | 'bridge'): LayerSpecification[] => {
    const filter: FilterSpecification =
      kind === 'bridge'
        ? ['all', ROAD_FILTER, ['==', ['get', 'brunnel'], 'bridge']]
        : ['all', ROAD_FILTER, ['!=', ['get', 'brunnel'], 'bridge']];
    const tunnelOpacity: ExpressionSpecification = ['case', ['==', ['get', 'brunnel'], 'tunnel'], 0.45, 1];
    const casingPaint = skin
      ? { 'line-color': kind === 'bridge' ? c.bridgeCasing : byClass(skin.stroke), 'line-width': skinWidth(skinClass, true) }
      : { 'line-color': casingColor(kind === 'bridge'), 'line-width': widthExpr(true, roadScale) };
    const fillPaint = skin
      ? { 'line-color': ['step', ['zoom'], byClass(skin.medium), 13.5, byClass(skin.strong)] as ExpressionSpecification, 'line-width': skinWidth(skinClass, false) }
      : { 'line-color': fillColor, 'line-width': widthExpr(false, roadScale) };
    return [
      {
        id: `${kind}-casing`,
        type: 'line',
        source: 'omt',
        'source-layer': 'transportation',
        filter,
        layout: { 'line-cap': 'round', 'line-join': 'round', 'line-sort-key': sortKey },
        paint: { ...casingPaint, 'line-opacity': tunnelOpacity },
      },
      {
        id: `${kind}-fill`,
        type: 'line',
        source: 'omt',
        'source-layer': 'transportation',
        filter,
        layout: { 'line-cap': 'round', 'line-join': 'round', 'line-sort-key': sortKey },
        paint: { ...fillPaint, 'line-opacity': tunnelOpacity },
      },
    ];
  };

  const layers: LayerSpecification[] = [
    { id: 'land', type: 'background', paint: { 'background-color': c.land } },
    {
      id: 'landuse',
      type: 'fill',
      source: 'omt',
      'source-layer': 'landuse',
      paint: {
        'fill-color': [
          'match', ['get', 'class'],
          ['residential', 'suburb', 'neighbourhood'], c.residential,
          ['industrial', 'commercial', 'retail', 'railway'], c.industrial,
          ['cemetery', 'pitch', 'stadium', 'playground'], c.park,
          c.land,
        ],
        'fill-opacity': ['interpolate', ['linear'], ['zoom'], 8, 0, 11, 1],
      },
    },
    // Waze draws no woods or grass, only parks: keep landcover for the google theme only.
    ...(skin ? [] : [
      {
        id: 'landcover',
        type: 'fill',
        source: 'omt',
        'source-layer': 'landcover',
        paint: {
          'fill-color': [
            'match', ['get', 'class'],
            ['wood', 'forest'], c.wood,
            ['sand', 'beach'], c.sand,
            c.park,
          ],
          'fill-opacity': 0.9,
        },
      },
    ] as LayerSpecification[]),
    { id: 'park', type: 'fill', source: 'omt', 'source-layer': 'park', paint: { 'fill-color': c.park } },
    { id: 'water', type: 'fill', source: 'omt', 'source-layer': 'water', paint: { 'fill-color': c.water } },
    {
      id: 'waterway',
      type: 'line',
      source: 'omt',
      'source-layer': 'waterway',
      paint: { 'line-color': c.waterLine, 'line-width': ['interpolate', ['linear'], ['zoom'], 8, 0.5, 16, 4] },
    },
    {
      id: 'aeroway',
      type: 'line',
      source: 'omt',
      'source-layer': 'aeroway',
      minzoom: 11,
      filter: ['match', ['get', 'class'], ['runway', 'taxiway'], true, false],
      paint: { 'line-color': c.service, 'line-width': ['interpolate', ['exponential', 1.5], ['zoom'], 11, 2, 17, 40] },
    },
    {
      id: 'building',
      type: 'fill',
      source: 'omt',
      'source-layer': 'building',
      minzoom: 14,
      paint: {
        'fill-color': c.building,
        'fill-outline-color': c.buildingLine,
        'fill-opacity': ['interpolate', ['linear'], ['zoom'], 14, 0, 15.5, 1],
      },
    },
    {
      id: 'boundary',
      type: 'line',
      source: 'omt',
      'source-layer': 'boundary',
      filter: ['all', ['<=', ['get', 'admin_level'], 4], ['!=', ['get', 'maritime'], 1]],
      paint: { 'line-color': c.boundary, 'line-width': 1, 'line-dasharray': [3, 2] },
    },
    {
      id: 'path',
      type: 'line',
      source: 'omt',
      'source-layer': 'transportation',
      minzoom: 15,
      filter: ['match', ['get', 'class'], ['path'], true, false],
      paint: { 'line-color': c.path, 'line-width': 1.2, 'line-dasharray': [2, 2] },
    },
    {
      id: 'rail',
      type: 'line',
      source: 'omt',
      'source-layer': 'transportation',
      minzoom: 11,
      filter: ['match', ['get', 'class'], ['rail', 'transit'], true, false],
      paint: { 'line-color': c.rail, 'line-width': ['interpolate', ['linear'], ['zoom'], 11, 0.8, 18, 3] },
    },
    ...roadLayers('road'),
    ...roadLayers('bridge'),

    /* ---------------------------- 3D buildings ---------------------------- */
    // Soft "cartoon" 3D, like the regular (non-satellite) 3D view in big map apps:
    // shaded walls, a bright roof cap with a light rim, and a soft ground shadow.
    // Heights come from OpenStreetMap; buildings with no data get ~5 m.
    {
      id: 'building-shadow',
      type: 'fill',
      source: 'omt',
      'source-layer': 'building',
      minzoom: BUILDINGS_3D_MINZOOM,
      filter: ['!=', ['get', 'hide_3d'], true],
      paint: {
        'fill-color': c.shadow,
        'fill-opacity': ['interpolate', ['linear'], ['zoom'], BUILDINGS_3D_MINZOOM, 0, BUILDINGS_3D_MINZOOM + 1, dark ? 0.55 : 0.28],
        'fill-translate': ['interpolate', ['exponential', 2], ['zoom'], 15, ['literal', [1.5, 1.5]], 18, ['literal', [9, 9]]],
        'fill-translate-anchor': 'viewport',
        'fill-antialias': false,
      },
    },
    {
      id: 'building-3d',
      type: 'fill-extrusion',
      source: 'omt',
      'source-layer': 'building',
      minzoom: BUILDINGS_3D_MINZOOM,
      filter: ['!=', ['get', 'hide_3d'], true],
      paint: {
        'fill-extrusion-color': c.wall,
        // Buildings "grow" out of the ground as you zoom in.
        'fill-extrusion-height': grow(['coalesce', ['get', 'render_height'], 5]),
        'fill-extrusion-base': ['coalesce', ['get', 'render_min_height'], 0],
        'fill-extrusion-opacity': 1,
        'fill-extrusion-vertical-gradient': true,
      },
    },
    {
      // Thin bright slab on top of each building: makes roofs pop and draws a light rim.
      id: 'building-roof',
      type: 'fill-extrusion',
      source: 'omt',
      'source-layer': 'building',
      minzoom: BUILDINGS_3D_MINZOOM,
      filter: ['!=', ['get', 'hide_3d'], true],
      paint: {
        'fill-extrusion-color': c.roof,
        'fill-extrusion-base': grow(['coalesce', ['get', 'render_height'], 5]),
        'fill-extrusion-height': grow(['+', ['coalesce', ['get', 'render_height'], 5], 0.8]),
        'fill-extrusion-opacity': 1,
        'fill-extrusion-vertical-gradient': false,
      },
    },

    /* ---------------------------- labels ---------------------------- */
    {
      id: 'water-name',
      type: 'symbol',
      source: 'omt',
      'source-layer': 'water_name',
      layout: { 'text-field': name, 'text-font': FONT_ITALIC, 'text-size': 13, 'symbol-placement': 'point' },
      paint: { 'text-color': c.waterLabel, 'text-halo-color': c.water, 'text-halo-width': 1.5 },
    },
    {
      id: 'road-name',
      type: 'symbol',
      source: 'omt',
      'source-layer': 'transportation_name',
      minzoom: 13,
      filter: ['match', ['get', 'class'], ['primary', 'secondary', 'tertiary', 'minor', 'trunk'], true, false],
      layout: {
        'text-field': name,
        'text-font': FONT,
        'text-size': ['interpolate', ['linear'], ['zoom'], 13, 10.5, 18, 14],
        'symbol-placement': 'line',
        'text-padding': 6,
        'symbol-spacing': 350,
      },
      paint: { 'text-color': c.label, 'text-halo-color': c.labelHalo, 'text-halo-width': 2 },
    },
    {
      // Highway numbers drawn as little "shields" via a thick halo.
      id: 'road-shield',
      type: 'symbol',
      source: 'omt',
      'source-layer': 'transportation_name',
      minzoom: 8,
      filter: ['all', ['match', ['get', 'class'], ['motorway', 'trunk'], true, false], ['has', 'ref']],
      layout: {
        'text-field': ['get', 'ref'],
        'text-font': FONT_BOLD,
        'text-size': 11,
        'symbol-placement': 'line',
        'symbol-spacing': 500,
        'text-rotation-alignment': 'viewport',
        'text-padding': 12,
      },
      paint: { 'text-color': c.shieldText, 'text-halo-color': c.motorway, 'text-halo-width': 4 },
    },
    {
      id: 'housenumber',
      type: 'symbol',
      source: 'omt',
      'source-layer': 'housenumber',
      minzoom: 17.5,
      layout: { 'text-field': ['get', 'housenumber'], 'text-font': FONT, 'text-size': 10 },
      paint: { 'text-color': c.labelMuted, 'text-halo-color': c.labelHalo, 'text-halo-width': 1 },
    },
    {
      id: 'poi',
      type: 'symbol',
      source: 'omt',
      'source-layer': 'poi',
      minzoom: 16,
      filter: ['<=', ['get', 'rank'], 20],
      layout: { 'text-field': name, 'text-font': FONT, 'text-size': 11, 'text-max-width': 8 },
      paint: { 'text-color': c.labelMuted, 'text-halo-color': c.labelHalo, 'text-halo-width': 1.5 },
    },
    {
      id: 'place-minor',
      type: 'symbol',
      source: 'omt',
      'source-layer': 'place',
      minzoom: 12,
      filter: ['match', ['get', 'class'], ['suburb', 'neighbourhood', 'quarter', 'hamlet'], true, false],
      layout: {
        'text-field': ['upcase', name],
        'text-font': FONT_BOLD,
        'text-size': ['interpolate', ['linear'], ['zoom'], 12, 10, 16, 13],
        'text-letter-spacing': 0.12,
        'text-max-width': 7,
      },
      paint: { 'text-color': c.labelMuted, 'text-halo-color': c.labelHalo, 'text-halo-width': 1.5 },
    },
    {
      id: 'place-town',
      type: 'symbol',
      source: 'omt',
      'source-layer': 'place',
      filter: ['match', ['get', 'class'], ['town', 'village'], true, false],
      minzoom: 8,
      layout: {
        'text-field': name,
        'text-font': FONT_BOLD,
        'text-size': ['interpolate', ['linear'], ['zoom'], 8, 11, 14, 16],
        'text-transform': skin ? 'uppercase' : 'none',
        'text-letter-spacing': skin ? 0.06 : 0,
      },
      paint: { 'text-color': c.label, 'text-halo-color': c.labelHalo, 'text-halo-width': 2 },
    },
    {
      id: 'place-city',
      type: 'symbol',
      source: 'omt',
      'source-layer': 'place',
      filter: ['match', ['get', 'class'], ['city'], true, false],
      maxzoom: 15,
      layout: {
        'text-field': name,
        'text-font': FONT_BOLD,
        'text-size': ['interpolate', ['linear'], ['zoom'], 4, 11, 12, 20],
        'symbol-sort-key': ['get', 'rank'],
      },
      paint: { 'text-color': c.label, 'text-halo-color': c.labelHalo, 'text-halo-width': 2.5 },
    },
    {
      id: 'place-country',
      type: 'symbol',
      source: 'omt',
      'source-layer': 'place',
      filter: ['match', ['get', 'class'], ['country', 'state'], true, false],
      maxzoom: 8,
      layout: {
        'text-field': name,
        'text-font': FONT_BOLD,
        'text-size': ['match', ['get', 'class'], 'country', 14, 11],
        'text-transform': 'uppercase',
        'text-letter-spacing': 0.1,
      },
      paint: { 'text-color': c.labelMuted, 'text-halo-color': c.labelHalo, 'text-halo-width': 2 },
    },
  ];

  if (BASEMAP) {
    // Swap the vector tiles for two local GeoJSON files; layers from other source-layers have no data, so drop them.
    const dir = pageRelative(BASEMAP.replace(/\/?$/, '/'));
    const local = layers
      .filter((l) => !('source' in l) || ['transportation', 'water'].includes((l as { 'source-layer'?: string })['source-layer'] ?? ''))
      .map((l) => {
        if (!('source' in l)) return l;
        const { 'source-layer': sl, ...rest } = l as LayerSpecification & { 'source-layer': string };
        return { ...rest, source: sl } as LayerSpecification;
      });
    return {
      version: 8,
      name: `roam-${theme}-local`,
      glyphs: GLYPHS,
      light: { anchor: 'viewport', color: dark ? '#d6e2ff' : '#ffffff', intensity: dark ? 0.4 : 0.15, position: [1.15, 300, 40] },
      sources: {
        // filled from roads.json (compact) by attachRoads(); see compactRoads.ts
        transportation: { type: 'geojson', data: { type: 'FeatureCollection', features: [] }, tolerance: 0.5 },
        water: { type: 'geojson', data: `${dir}water.geojson` },
      },
      layers: local,
    };
  }

  return {
    version: 8,
    name: `roam-${theme}`,
    glyphs: GLYPHS,
    light:
      dark
        ? { anchor: 'viewport', color: '#d6e2ff', intensity: 0.4, position: [1.15, 300, 40] }
        : { anchor: 'viewport', color: '#ffffff', intensity: 0.15, position: [1.15, 300, 40] },
    sources: { omt: vectorSource() },
    layers,
  };
}
