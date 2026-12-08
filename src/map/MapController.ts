import type { Feature, FeatureCollection } from 'geojson';
import { Map as MLMap, Marker, setWorkerUrl, type ExpressionSpecification, type GeoJSONSource } from 'maplibre-gl';
// MapLibre v6 ships its web worker as a separate file; let Vite emit it and point MapLibre at it.
import workerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?url';
import 'maplibre-gl/dist/maplibre-gl.css';
import { MAP_STYLE_DAY, MAP_STYLE_NIGHT, TOMTOM_KEY } from '../config';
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

  constructor(container: HTMLElement, center: LngLat, dark: boolean) {
    this.dark = dark;
    this.map = new MLMap({
      container,
      style: dark ? MAP_STYLE_NIGHT : MAP_STYLE_DAY,
      center,
      zoom: 13,
      maxPitch: 70,
      attributionControl: { compact: true },
    });

    const m = this.map;
    m.on('style.load', () => this.installLayers());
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
      const width: ExpressionSpecification = ['interpolate', ['exponential', 1.5], ['zoom'], 10, 4, 15, 9, 19, 26];
      const casing: ExpressionSpecification = ['interpolate', ['exponential', 1.5], ['zoom'], 10, 7, 15, 13, 19, 34];
      m.addLayer(
        {
          id: 'route-alt',
          type: 'line',
          source: 'routes',
          filter: ['==', ['get', 'active'], false],
          layout: { 'line-cap': 'round', 'line-join': 'round' },
          paint: { 'line-color': this.dark ? '#5b6b8c' : '#9aa9c6', 'line-width': width },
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
          paint: { 'line-color': '#0b3d91', 'line-width': casing },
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
          paint: { 'line-color': '#2f80ff', 'line-width': width },
        },
        firstSymbol,
      );
    }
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
    this.map.setStyle(dark ? MAP_STYLE_NIGHT : MAP_STYLE_DAY, { diff: false });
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
      el.innerHTML = '<div class="user-puck-arrow"></div>';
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
