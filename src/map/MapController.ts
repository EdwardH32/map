import { darken, SKINS } from './wazeSkin';
import type { Feature, FeatureCollection } from 'geojson';
import { AttributionControl, Map as MLMap, Marker, setWorkerUrl, type ExpressionSpecification, type GeoJSONSource } from 'maplibre-gl';
// MapLibre v6 ships its web worker as a separate file; let Vite emit it and point MapLibre at it.
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import 'maplibre-gl/dist/maplibre-gl.css';
import { MAP_STYLE_DAY, MAP_STYLE_NIGHT, TOMTOM_KEY } from '../config';
import { attachRoads } from './compactRoads';
import { basemapRoadsUrl, buildStyle } from './style';
import { boundsOverlap, loadTownIndex, viewOverlapsTown, type TownIndexEntry } from './townIndex';
import type { TownModel } from './townModels';

const styleFor = (dark: boolean) => (dark ? MAP_STYLE_NIGHT || buildStyle('night') : MAP_STYLE_DAY || buildStyle('day'));
import { boundsOf } from '../lib/geo';
import { REPORT_TYPES } from '../lib/reportTypes';
import type { Bounds, Fix, LngLat, Report, Route } from '../types';

type FC = FeatureCollection;
const EMPTY: FC = { type: 'FeatureCollection', features: [] };

setWorkerUrl(workerUrl);

export class MapController {
  readonly map: MLMap;
  private routes: Route[] = [];
  private activeIdx = 0;
  private remaining: LngLat[] | null = null;
  private trafficOn = false;
  private buildings3d = true;
  private townIndex: TownIndexEntry[] = [];
  private towns = new Map<string, TownModel>();
  private townsLoading = new Set<string>();
  private townCheckQueued = false;
  private townRetry = new Set<string>();
  private dark: boolean;
  private user: Marker | null = null;
  private dest: Marker | null = null;
  private reportMarkers = new Map<string, Marker>();
  private navPadding = false;

  onLongPress?: (c: LngLat) => void;
  onRouteClick?: (idx: number) => void;
  onUserMove?: () => void;
  onReportClick?: (r: Report) => void;
  onViewChange?: () => void;
  onPitchChange?: (tilted: boolean) => void;

  constructor(container: HTMLElement, center: LngLat, dark: boolean) {
    this.dark = dark;
    this.map = new MLMap({
      container,
      style: styleFor(dark),
      center,
      zoom: 13,
      maxPitch: 70,
      attributionControl: false,
    });
    this.map.addControl(new AttributionControl({ compact: true }), 'top-left');

    const m = this.map;
    // ?debug exposes the map for automated screenshots / poking around in devtools.
    if (import.meta.env.DEV || location.search.includes('debug')) (window as unknown as { __map: MLMap }).__map = m;
    m.on('style.load', () => this.installLayers());
    if (basemapRoadsUrl()) void attachRoads(m, basemapRoadsUrl());
    m.on('contextmenu', (e) => this.onLongPress?.([e.lngLat.lng, e.lngLat.lat]));
    m.on('click', 'route-alt', (e) => {
      const idx = e.features?.[0]?.properties?.idx;
      if (typeof idx === 'number') this.onRouteClick?.(idx);
    });
    m.on('mouseenter', 'route-alt', () => (m.getCanvas().style.cursor = 'pointer'));
    m.on('mouseleave', 'route-alt', () => (m.getCanvas().style.cursor = ''));

    // Any user gesture breaks "follow me" mode.
    const userMoved = (e: { originalEvent?: unknown }) => e.originalEvent && this.onUserMove?.();
    m.on('dragstart', userMoved);
    m.on('rotatestart', userMoved);
    m.on('pitchstart', userMoved);

    m.on('moveend', () => this.onViewChange?.());
    // Detailed town models: load when in view, swap out generic buildings while on screen.
    loadTownIndex().then((idx) => {
      this.townIndex = idx;
      this.checkTowns();
    });
    m.on('move', () => {
      if (this.townCheckQueued) return;
      this.townCheckQueued = true;
      requestAnimationFrame(() => {
        this.townCheckQueued = false;
        this.checkTowns();
      });
    });
    m.on('pitchend', () => this.onPitchChange?.(m.getPitch() > 10));

    // Touch long-press → same as right-click.
    let timer: ReturnType<typeof setTimeout> | undefined;
    const cancel = () => clearTimeout(timer);
    m.on('touchstart', (e) => {
      cancel();
      if (e.originalEvent.touches.length !== 1) return;
      const c: LngLat = [e.lngLat.lng, e.lngLat.lat];
      timer = setTimeout(() => this.onLongPress?.(c), 600);
    });
    m.on('touchend', cancel);
    m.on('touchmove', cancel);
    m.on('dragstart', cancel);
  }

  /* ---------------------------- layers ---------------------------- */

  private installLayers() {
    const m = this.map;
    this.applyBuildings3d();
    const firstSymbol = m.getStyle().layers?.find((l) => l.type === 'symbol')?.id;

    if (TOMTOM_KEY && !m.getSource('traffic')) {
      const style = this.dark ? 'relative0-dark' : 'relative0';
      m.addSource('traffic', {
        type: 'raster',
        tiles: [`https://api.tomtom.com/traffic/map/4/tile/flow/${style}/{z}/{x}/{y}.png?key=${TOMTOM_KEY}&tileSize=256`],
        tileSize: 256,
        attribution: 'Traffic © TomTom',
      });
      m.addLayer(
        {
          id: 'traffic',
          type: 'raster',
          source: 'traffic',
          layout: { visibility: this.trafficOn ? 'visible' : 'none' },
          paint: { 'raster-opacity': 0.9 },
        },
        firstSymbol,
      );
    }

    if (!m.getSource('routes')) {
      m.addSource('routes', { type: 'geojson', data: this.routesFC() });
      const width: ExpressionSpecification = ['interpolate', ['exponential', 1.5], ['zoom'], 10, 5, 15, 11, 19, 32];
      const casing: ExpressionSpecification = ['interpolate', ['exponential', 1.5], ['zoom'], 10, 9, 15, 17, 19, 42];
      m.addLayer(
        {
          id: 'route-alt',
          type: 'line',
          source: 'routes',
          filter: ['==', ['get', 'active'], false],
          layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: { 'line-color': this.dark ? '#56627c' : '#a7b4cc', 'line-width': width },
        },
        firstSymbol,
      );
      m.addLayer(
        {
          id: 'route-casing',
          type: 'line',
          source: 'routes',
          filter: ['==', ['get', 'active'], true],
          layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: { 'line-color': this.dark ? darken(0.6, SKINS.night.navigation) : '#1580c8', 'line-width': casing },
        },
        firstSymbol,
      );
      m.addLayer(
        {
          id: 'route-line',
          type: 'line',
          source: 'routes',
          filter: ['==', ['get', 'active'], true],
          layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: { 'line-color': this.dark ? SKINS.night.navigation : '#3cc4ff', 'line-width': width },
        },
        firstSymbol,
      );
    }

    for (const t of this.towns.values()) this.addTownLayer(t);
    this.applyBuildings3d();
  }

  /* ---------------------------- detailed town models ---------------------------- */

  private townLayerId(t: TownModel) {
    return `town-${t.entry.slug}`;
  }

  private addTownLayer(t: TownModel) {
    const m = this.map;
    const id = this.townLayerId(t);
    if (m.getLayer(id)) return;
    // isStyleLoaded() is also false while tiles are still loading: retry once the map settles,
    // otherwise a model that finishes downloading mid-load never gets drawn.
    if (!m.isStyleLoaded()) {
      if (!this.townRetry.has(id)) {
        this.townRetry.add(id);
        m.once('idle', () => {
          this.townRetry.delete(id);
          if (this.towns.get(t.entry.slug) === t) {
            this.addTownLayer(t);
            this.applyBuildings3d();
          }
        });
      }
      return;
    }
    t.setTheme(this.dark ? 'night' : 'day');
    // Above roads and generic buildings, below the route line and labels.
    m.addLayer(t.layer(id), m.getLayer('route-alt') ? 'route-alt' : undefined);
    m.setLayerZoomRange(id, 14, 24);
  }

  private checkTowns() {
    if (!this.townIndex.length) return;
    const b = this.map.getBounds();
    const [w, s, e, n] = [b.getWest(), b.getSouth(), b.getEast(), b.getNorth()];
    if (this.buildings3d && this.map.getZoom() >= 13) {
      for (const entry of this.townIndex) {
        if (this.towns.has(entry.slug) || this.townsLoading.has(entry.slug) || !boundsOverlap(entry, w, s, e, n)) continue;
        this.townsLoading.add(entry.slug);
        import('./townModels')
          .then(({ loadTownModel }) => loadTownModel(entry, this.dark ? 'night' : 'day'))
          .then((t) => {
            this.towns.set(entry.slug, t);
            this.addTownLayer(t);
            this.applyBuildings3d();
          })
          .catch((err) => console.warn('town model', entry.slug, err))
          .finally(() => this.townsLoading.delete(entry.slug));
      }
    }
    // Free towns well outside the view (a whole county of models would not fit in a phone's memory).
    const dw = e - w, dh = n - s;
    for (const [slug, t] of this.towns) {
      if (boundsOverlap(t.entry, w - dw, s - dh, e + dw, n + dh)) continue;
      const id = this.townLayerId(t);
      if (this.map.getLayer(id)) this.map.removeLayer(id);
      t.dispose();
      this.towns.delete(slug);
    }
    this.applyBuildings3d();
  }

  private routesFC(): FC {
    const features: Feature[] = this.routes.map((r, idx) => {
      const active = idx === this.activeIdx;
      const coords = active && this.remaining ? this.remaining : r.coords;
      return {
        type: 'Feature',
        properties: { idx, active },
        geometry: { type: 'LineString', coordinates: coords },
      };
    });
    // Draw active route last.
    features.sort((a, b) => Number(a.properties!.active) - Number(b.properties!.active));
    return { type: 'FeatureCollection', features };
  }

  private refreshRoutes() {
    (this.map.getSource('routes') as GeoJSONSource | undefined)?.setData(this.routes.length ? this.routesFC() : EMPTY);
  }

  setRoutes(routes: Route[], activeIdx: number) {
    this.routes = routes;
    this.activeIdx = activeIdx;
    this.remaining = null;
    this.refreshRoutes();
  }

  setRemaining(line: LngLat[] | null) {
    this.remaining = line;
    this.refreshRoutes();
  }

  setDark(dark: boolean) {
    if (dark === this.dark) return;
    this.dark = dark;
    for (const t of this.towns.values()) t.setTheme(dark ? 'night' : 'day');
    this.map.setStyle(styleFor(dark), { diff: false });
  }

  setBuildings3d(on: boolean) {
    this.buildings3d = on;
    this.checkTowns();
  }

  private applyBuildings3d() {
    const m = this.map;
    let inTown = false;
    if (this.towns.size) {
      const b = m.getBounds();
      for (const t of this.towns.values()) {
        // Only count a town whose layer is actually on the map, so boxes never vanish with nothing to replace them.
        if (m.getLayer(this.townLayerId(t)) && viewOverlapsTown(t.entry, b.getWest(), b.getSouth(), b.getEast(), b.getNorth())) inTown = true;
      }
    }
    const set = (id: string, on: boolean) => {
      if (m.getLayer(id) && m.getLayoutProperty(id, 'visibility') !== (on ? 'visible' : 'none')) {
        m.setLayoutProperty(id, 'visibility', on ? 'visible' : 'none');
      }
    };
    set('building-shadow', this.buildings3d);
    // Generic OSM boxes give way to the detailed model while it's on screen.
    set('building-3d', this.buildings3d && !inTown);
    set('building-roof', this.buildings3d && !inTown);
    for (const t of this.towns.values()) set(this.townLayerId(t), this.buildings3d);
  }

  /** Toggle between flat top-down and a tilted 3D view. Returns true if now tilted. */
  toggleTilt(): boolean {
    const m = this.map;
    const tilted = m.getPitch() > 10;
    if (tilted) {
      m.easeTo({ pitch: 0, bearing: 0, duration: 700 });
    } else {
      m.easeTo({ pitch: 60, zoom: Math.max(m.getZoom(), 16.3), duration: 900 });
    }
    return !tilted;
  }

  isTilted() {
    return this.map.getPitch() > 10;
  }

  setTraffic(on: boolean) {
    this.trafficOn = on;
    if (this.map.getLayer('traffic')) this.map.setLayoutProperty('traffic', 'visibility', on ? 'visible' : 'none');
  }

  /* ---------------------------- markers ---------------------------- */

  setUser(fix: Fix | null, navigating: boolean) {
    if (!fix) {
      this.user?.remove();
      this.user = null;
      return;
    }
    if (!this.user) {
      const el = document.createElement('div');
      el.className = 'user-puck';
      el.innerHTML =
        '<div class="puck-dot"><div class="puck-heading"></div></div>' +
        '<svg class="puck-nav" viewBox="0 0 40 40"><path d="M20 3 L35 35 L20 27 L5 35 Z" fill="#3cc4ff" stroke="#fff" stroke-width="3" stroke-linejoin="round"/></svg>';
      this.user = new Marker({ element: el, rotationAlignment: 'map', pitchAlignment: 'map' })
        .setLngLat(fix.coord)
        .addTo(this.map);
    }
    const user = this.user;
    user.setLngLat(fix.coord);
    user.getElement().classList.toggle('has-heading', fix.heading != null);
    user.getElement().classList.toggle('navigating', navigating);
    if (fix.heading != null) user.setRotation(fix.heading);
  }

  setDestination(c: LngLat | null) {
    this.dest?.remove();
    this.dest = null;
    if (!c) return;
    const el = document.createElement('div');
    el.className = 'dest-pin';
    el.innerHTML = '<span>🏁</span>';
    this.dest = new Marker({ element: el, anchor: 'bottom' }).setLngLat(c).addTo(this.map);
  }

  setReports(reports: Report[]) {
    const seen = new Set<string>();
    for (const r of reports) {
      seen.add(r.id);
      let mk = this.reportMarkers.get(r.id);
      if (!mk) {
        const meta = REPORT_TYPES[r.type];
        const el = document.createElement('button');
        el.className = 'report-pin';
        el.style.setProperty('--c', meta.color);
        el.title = meta.label;
        el.innerHTML = `<span class="pin-shape"></span><span class="pin-emoji">${meta.emoji}</span>`;
        mk = new Marker({ element: el, anchor: 'bottom' }).setLngLat([r.lng, r.lat]).addTo(this.map);
        this.reportMarkers.set(r.id, mk);
      }
      // Re-bind so the handler always sees the latest report data (votes etc.).
      const marker: Marker = mk;
      marker.getElement().onclick = (e) => {
        e.stopPropagation();
        this.onReportClick?.(r);
      };
    }
    for (const [id, mk] of this.reportMarkers) {
      if (!seen.has(id)) {
        mk.remove();
        this.reportMarkers.delete(id);
      }
    }
  }

  /* ---------------------------- camera ---------------------------- */

  follow(fix: Fix) {
    const m = this.map;
    const speed = fix.speed ?? 0;
    // Zoom out as speed increases so you see further ahead on highways.
    const zoom = speed > 25 ? 15.3 : speed > 15 ? 16 : 16.8;
    if (!this.navPadding) {
      this.navPadding = true;
      m.setPadding({ top: m.getContainer().clientHeight * 0.4, bottom: 0, left: 0, right: 0 });
    }
    m.easeTo({
      center: fix.coord,
      bearing: fix.heading ?? m.getBearing(),
      pitch: 55,
      zoom,
      duration: 900,
      easing: (t) => t,
    });
  }

  flyTo(c: LngLat, zoom = 15) {
    this.map.flyTo({ center: c, zoom, essential: true });
  }

  fitRoute(route: Route, padding = { top: 140, bottom: 300, left: 50, right: 90 }) {
    this.resetCamera(false);
    this.map.fitBounds(boundsOf(route.coords), { padding, duration: 800, bearing: 0, pitch: 0 });
  }

  resetCamera(animate = true) {
    this.navPadding = false;
    this.map.setPadding({ top: 0, bottom: 0, left: 0, right: 0 });
    if (animate) this.map.easeTo({ pitch: 0, bearing: 0, duration: 600 });
  }

  center(): LngLat {
    const c = this.map.getCenter();
    return [c.lng, c.lat];
  }

  bounds(pad = 0.5): Bounds {
    const b = this.map.getBounds();
    const dx = (b.getEast() - b.getWest()) * pad;
    const dy = (b.getNorth() - b.getSouth()) * pad;
    return { west: b.getWest() - dx, east: b.getEast() + dx, south: b.getSouth() - dy, north: b.getNorth() + dy };
  }

  resize() {
    this.map.resize();
  }

  destroy() {
    this.map.remove();
  }
}
