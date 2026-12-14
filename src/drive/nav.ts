// Navigation for the drive game: pick a destination, get a route, follow it with a turn banner, ETA, voice
// prompts and automatic rerouting, Google-Maps-dark style. Optional autopilot drives the route for you.
import { Marker, type ExpressionSpecification, type GeoJSONSource, type Map as MLMap } from 'maplibre-gl';
import { RouteTracker, type Progress, type Router, type Step, type XY } from './router';

export interface Destination {
  x: number;
  y: number;
  label: string;
  /** building index, -1 for none */
  idx: number;
}

export interface SearchHit {
  label: string;
  sub: string;
  pick: () => Destination | null | Promise<Destination | null>;
}

const OFF_ROUTE_M = 25;
const ARRIVE_M = 14;

const esc = (t: string) => t.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

/** US-style distance: feet up to ~0.2 mi, then miles. */
export function fmtDist(m: number) {
  const ft = m * 3.28084;
  if (ft < 30) return 'now';
  if (ft < 1000) return `${Math.max(50, Math.round(ft / 50) * 50)} ft`;
  const mi = m / 1609.34;
  return `${mi < 10 ? mi.toFixed(1) : Math.round(mi)} mi`;
}

const spokenDist = (m: number) => {
  const ft = m * 3.28084;
  if (ft < 1000) return `${Math.max(100, Math.round(ft / 100) * 100)} feet`;
  const mi = m / 1609.34;
  if (mi < 0.35) return 'a quarter mile';
  if (mi < 0.7) return 'half a mile';
  return `${mi.toFixed(1)} miles`;
};

const VERB: Record<Step['turn'], string> = {
  depart: 'Head',
  straight: 'Continue',
  'slight-left': 'Slight left',
  left: 'Turn left',
  'sharp-left': 'Sharp left',
  'slight-right': 'Slight right',
  right: 'Turn right',
  'sharp-right': 'Sharp right',
  uturn: 'Make a U-turn',
  arrive: 'Arrive',
};

function instruction(s: Step, dest: string) {
  if (s.turn === 'arrive') return dest ? `Arrive at ${dest}` : 'Arrive at your destination';
  return s.name ? `${VERB[s.turn]} onto ${s.name}` : VERB[s.turn];
}

/** Turn arrow as inline SVG (24 × 24), drawn from the turn angle. */
export function turnIcon(s: Step, size = 40) {
  const svg = (body: string) =>
    `<svg width="${size}" height="${size}" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round">${body}</svg>`;
  if (s.turn === 'arrive')
    return svg('<path d="M12 22s-6.5-6.2-6.5-11.2a6.5 6.5 0 0 1 13 0C18.5 15.8 12 22 12 22z" fill="currentColor" stroke="none"/><circle cx="12" cy="10.8" r="2.4" fill="#146c2e" stroke="none"/>');
  const head = (x: number, y: number, a: number) => {
    // filled arrowhead with its tip at (x, y), pointing along a (radians clockwise from up)
    const sx = Math.sin(a), sy = -Math.cos(a);
    const bx = x - sx * 5, by = y - sy * 5;
    const px = -sy * 4, py = sx * 4;
    return `<path d="M${x.toFixed(1)} ${y.toFixed(1)} L${(bx + px).toFixed(1)} ${(by + py).toFixed(1)} L${(bx - px).toFixed(1)} ${(by - py).toFixed(1)}Z" fill="currentColor" stroke-width="1.2"/>`;
  };
  if (s.turn === 'uturn') return svg(`<path d="M15 22V10.5a4.5 4.5 0 0 0-9 0V15"/>${head(6, 19, Math.PI)}`);
  const a = (Math.max(-150, Math.min(150, s.turn === 'straight' || s.turn === 'depart' ? 0 : s.angle)) * Math.PI) / 180;
  const ex = 12 + Math.sin(a) * 8, ey = 12 - Math.cos(a) * 8;
  const tipx = ex + Math.sin(a) * 1.5, tipy = ey - Math.cos(a) * 1.5;
  const line = Math.abs(a) < 0.01 ? 'M12 23V6' : `M12 23V12L${ex.toFixed(1)} ${ey.toFixed(1)}`;
  return svg(`<path d="${line}"/>${head(Math.abs(a) < 0.01 ? 12 : tipx, Math.abs(a) < 0.01 ? 2.5 : tipy, a)}`);
}

export class Nav {
  tracker: RouteTracker | null = null;
  dest: Destination | null = null;
  progress: Progress | null = null;
  autopilot = false;
  voice = false;
  private map: MLMap;
  private router: Router;
  private toLngLat: (x: number, y: number) => [number, number];
  private toast: (m: string) => void;
  private el: HTMLElement;
  private pin: Marker;
  private routing = false;
  private offSince = 0;
  private wrongSince = 0;
  private lastReroute = 0;
  private lastDraw = 0;
  private lastBanner = 0;
  private spoken = new Set<string>();
  private gen = 0;
  /** called on arrival */
  onArrive: (d: Destination) => void = () => {};

  constructor(map: MLMap, router: Router, toLngLat: (x: number, y: number) => [number, number], toast: (m: string) => void) {
    this.map = map;
    this.router = router;
    this.toLngLat = toLngLat;
    this.toast = toast;
    this.el = document.getElementById('nav')!;
    const pinEl = document.createElement('div');
    pinEl.className = 'nav-pin';
    this.pin = new Marker({ element: pinEl, anchor: 'bottom' });
    this.el.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('.voice')) this.toggleVoice();
    });
  }

  /** Route line layers; call after every style load. */
  install() {
    const m = this.map;
    if (!m.getSource('nav-route')) m.addSource('nav-route', { type: 'geojson', data: { type: 'FeatureCollection', features: [] } });
    const before = m.getStyle().layers.find((l) => l.type === 'symbol')?.id;
    const w = (base: number): ExpressionSpecification => ['interpolate', ['exponential', 1.6], ['zoom'], 12, base * 0.5, 16, base * 1.4, 19, base * 5];
    if (!m.getLayer('nav-route-casing'))
      m.addLayer({ id: 'nav-route-casing', type: 'line', source: 'nav-route', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#1a4fb4', 'line-width': w(7.5) } }, before);
    if (!m.getLayer('nav-route'))
      m.addLayer({ id: 'nav-route', type: 'line', source: 'nav-route', layout: { 'line-cap': 'round', 'line-join': 'round' }, paint: { 'line-color': '#669df6', 'line-width': w(5.5) } }, before);
    this.draw(true);
  }

  get active() {
    return !!this.dest;
  }

  async go(dest: Destination, from: XY, heading: number) {
    this.dest = dest;
    this.spoken.clear();
    this.pin.setLngLat(this.toLngLat(dest.x, dest.y)).addTo(this.map);
    document.body.classList.add('navigating');
    this.el.hidden = false;
    if (!this.tracker) this.el.innerHTML = '<div class="turn"><div class="txt"><div class="dist">Routing…</div></div></div>';
    const ok = await this.reroute(from, heading);
    if (!ok && this.dest === dest) {
      this.toast('No route found there');
      this.stop();
    } else if (ok) this.say(`Starting route to ${dest.label}`);
  }

  private async reroute(from: XY, heading: number) {
    if (!this.dest) return false;
    const gen = ++this.gen;
    this.routing = true;
    this.lastReroute = performance.now();
    const r = await this.router.route(from, heading, [this.dest.x, this.dest.y]);
    this.routing = false;
    if (gen !== this.gen || !this.dest) return false;
    if (!r) return false;
    this.tracker = new RouteTracker(r);
    this.offSince = this.wrongSince = 0;
    this.spoken.clear();
    this.draw(true);
    return true;
  }

  stop() {
    this.gen++;
    this.dest = null;
    this.tracker = null;
    this.progress = null;
    this.autopilot = false;
    this.pin.remove();
    this.el.hidden = true;
    document.body.classList.remove('navigating');
    (this.map.getSource('nav-route') as GeoJSONSource | undefined)?.setData({ type: 'FeatureCollection', features: [] });
    speechSynthesis?.cancel?.();
  }

  toggleAutopilot() {
    if (!this.active) {
      this.toast('Autopilot needs a destination: press F');
      return;
    }
    this.autopilot = !this.autopilot;
    this.toast(this.autopilot ? 'Autopilot on: it steers and sets the speed. Brake (S or Space) to take over' : 'Autopilot off');
    this.lastBanner = 0;
  }

  toggleVoice() {
    this.voice = !this.voice;
    if (!this.voice) speechSynthesis?.cancel?.();
    this.toast(this.voice ? 'Voice guidance on' : 'Voice guidance off');
    this.lastBanner = 0;
  }

  private say(text: string) {
    if (!this.voice || typeof speechSynthesis === 'undefined') return;
    const u = new SpeechSynthesisUtterance(text);
    u.rate = 1.05;
    speechSynthesis.speak(u);
  }

  /** Per frame: follow progress, reroute when off course, refresh the banner and line. */
  update(now: number, x: number, y: number, heading: number, speed: number) {
    const t = this.tracker;
    if (!this.dest || !t) return null;
    const p = (this.progress = t.update(x, y));
    // Arrived?
    if (p.remaining < ARRIVE_M || Math.hypot(x - this.dest.x, y - this.dest.y) < ARRIVE_M * 1.2 * (1 / Math.cos(Math.atan(Math.sinh(y / 6378137))))) {
      const d = this.dest;
      this.say(`You have arrived at ${d.label}`);
      this.toast(`Arrived: ${d.label}`);
      this.stop();
      this.onArrive(d);
      return null;
    }
    // Off route or driving the wrong way for a moment: reroute from here.
    const travel = speed < 0 ? heading + Math.PI : heading;
    const off = p.off > OFF_ROUTE_M;
    const wrong = Math.abs(speed) > 3 && Math.cos(travel - p.dir) < -0.5;
    this.offSince = off ? this.offSince || now : 0;
    this.wrongSince = wrong ? this.wrongSince || now : 0;
    if (!this.routing && now - this.lastReroute > 3000 && ((this.offSince && now - this.offSince > 1500) || (this.wrongSince && now - this.wrongSince > 2500))) {
      this.toast('Rerouting…');
      void this.reroute([x, y], travel);
    }
    // Voice: an early heads-up and a final call for each manoeuvre.
    const v = Math.abs(speed);
    const key = `${p.next.at.toFixed(0)}`;
    if (p.next.turn !== 'arrive' || p.remaining < 400) {
      const early = Math.max(150, v * 14), late = Math.max(35, v * 4);
      if (p.toNext < late && !this.spoken.has(`${key}l`)) {
        this.spoken.add(`${key}l`).add(`${key}e`);
        this.say(instruction(p.next, this.dest.label));
      } else if (p.toNext < early && p.toNext > late * 2 && !this.spoken.has(`${key}e`)) {
        this.spoken.add(`${key}e`);
        this.say(`In ${spokenDist(p.toNext)}, ${instruction(p.next, this.dest.label).replace(/^./, (c) => c.toLowerCase())}`);
      }
    }
    if (now - this.lastDraw > 200) this.draw(false, x, y);
    if (now - this.lastBanner > 150) this.banner(p);
    return p;
  }

  private draw(force: boolean, x?: number, y?: number) {
    const src = this.map.getSource('nav-route') as GeoJSONSource | undefined;
    if (!src || !this.tracker) return;
    this.lastDraw = performance.now();
    const t = this.tracker;
    const coords = x !== undefined && y !== undefined && !force ? t.remainingLine(x, y, this.toLngLat) : t.route.pts.map((p) => this.toLngLat(p[0], p[1]));
    src.setData({ type: 'Feature', properties: {}, geometry: { type: 'LineString', coordinates: coords } });
  }

  private banner(p: Progress) {
    this.lastBanner = performance.now();
    const d = this.dest!;
    const mins = Math.max(1, Math.round(p.eta / 60));
    const arrive = new Date(Date.now() + p.eta * 1000).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
    const then = p.then ? `<div class="then">Then ${turnIcon(p.then, 18)}</div>` : '';
    this.el.innerHTML = `
      <div class="turn">
        <div class="ico">${turnIcon(p.next)}</div>
        <div class="txt"><div class="dist">${fmtDist(p.toNext)}</div><div class="road">${esc(instruction(p.next, d.label))}</div></div>
      </div>
      ${then}
      <div class="foot">
        <div class="eta"><b>${mins} min</b> <span>${fmtDist(p.remaining).replace('now', '0 ft')} · ${arrive}</span></div>
        <div class="btns">
          <button class="chip${this.autopilot ? ' on' : ''}" data-k="p"><kbd>P</kbd> autopilot</button>
          <button class="chip voice${this.voice ? ' on' : ''}" aria-label="Voice guidance">${this.voice ? 'voice on' : 'voice off'}</button>
          <button class="chip end" data-k="escape">End</button>
        </div>
      </div>`;
  }

  /** Point to steer at for autopilot: a look-ahead along the route. */
  steerPoint(lookahead: number): XY | null {
    if (!this.tracker || !this.progress || this.progress.off > OFF_ROUTE_M) return null;
    return this.tracker.pointAt(this.progress.along + lookahead);
  }

  targetSpeed(): number | null {
    if (!this.tracker || !this.progress) return null;
    return this.tracker.targetSpeed(this.progress.along);
  }
}

/* ------------------------------------ search box ------------------------------------ */

export class GotoDialog {
  private el = document.getElementById('goto')!;
  private input = document.getElementById('goto-q') as HTMLInputElement;
  private list = document.getElementById('goto-list')!;
  private hits: SearchHit[] = [];
  private sel = 0;
  private search: (q: string) => SearchHit[];
  private choose: (d: Destination) => void;

  constructor(search: (q: string) => SearchHit[], choose: (d: Destination) => void) {
    this.search = search;
    this.choose = choose;
    this.input.addEventListener('input', () => this.refresh());
    this.input.addEventListener('keydown', (e) => {
      e.stopPropagation();
      if (e.key === 'Escape') this.close();
      else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        this.sel = (this.sel + (e.key === 'ArrowDown' ? 1 : -1) + this.hits.length) % Math.max(1, this.hits.length);
        this.render();
      } else if (e.key === 'Enter') this.pick(this.sel);
    });
    this.list.addEventListener('click', (e) => {
      const b = (e.target as HTMLElement).closest<HTMLElement>('[data-i]');
      if (b) this.pick(+b.dataset.i!);
    });
    this.el.addEventListener('click', (e) => {
      if (e.target === this.el) this.close();
    });
  }

  get open() {
    return this.el.classList.contains('open');
  }

  show() {
    this.el.classList.add('open');
    this.input.value = '';
    this.refresh();
    this.input.focus();
  }

  close() {
    this.el.classList.remove('open');
    this.input.blur();
  }

  refresh() {
    this.hits = this.search(this.input.value.trim());
    this.sel = 0;
    this.render();
  }

  private render() {
    this.list.innerHTML = this.hits.length
      ? this.hits.map((h, i) => `<button data-i="${i}" class="${i === this.sel ? 'sel' : ''}"><b>${esc(h.label)}</b><span>${esc(h.sub)}</span></button>`).join('')
      : '<div class="none">No matches</div>';
  }

  private async pick(i: number) {
    const h = this.hits[i];
    if (!h) return;
    const p = h.pick();
    if (p instanceof Promise) this.list.innerHTML = '<div class="none">Loading that town…</div>';
    const d = await p;
    if (!d) return;
    this.close();
    this.choose(d);
  }
}
