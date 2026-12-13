// The player's car as a flat top-down sprite, the way Waze draws its car icon: a vector drawing that lies flat
// over the map, turns with the heading, keeps the same size on screen at every zoom and always draws above buildings.
// Drawn from the top view of a white BMW E90 LCI sedan (carbon roof, sunroof, hood vents, L-shaped taillights).
import { Marker, type Map as MLMap } from 'maplibre-gl';

const INK = '#12161f';
const GLASS = '#1e2734';

// viewBox -10 0 120 250: x 0–100 is the body (1817 mm), y 0–250 its length (4520 mm), front at the top; mirrors stick out.
const SVG = `<svg viewBox="-10 0 120 250" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
  <defs>
    <linearGradient id="e90-paint" x1="0" x2="1" y1="0" y2="0">
      <stop offset="0" stop-color="#c3c9d1"/><stop offset="0.16" stop-color="#eef0f3"/>
      <stop offset="0.5" stop-color="#ffffff"/><stop offset="0.84" stop-color="#eef0f3"/><stop offset="1" stop-color="#c3c9d1"/>
    </linearGradient>
    <linearGradient id="e90-glass" x1="0" x2="1" y1="0" y2="1">
      <stop offset="0" stop-color="#3a4658"/><stop offset="0.45" stop-color="${GLASS}"/><stop offset="1" stop-color="#141a24"/>
    </linearGradient>
  </defs>
  <g stroke="${INK}" stroke-linejoin="round">
    <!-- mirrors -->
    <path d="M95 84 L106 80 Q109 84 107 89 L96 93 Z" fill="#17191d" stroke-width="2"/>
    <path d="M5 84 L-6 80 Q-9 84 -7 89 L4 93 Z" fill="#17191d" stroke-width="2"/>
    <!-- body -->
    <path fill="url(#e90-paint)" stroke-width="3" d="M50 2 C70 2 88 4 93 14 C97 22 99 40 99 58 C99 80 96 95 96 125 C96 150 99 170 99 192
      C99 215 97 232 92 240 C86 247 70 248 50 248 C30 248 14 247 8 240 C3 232 1 215 1 192 C1 170 4 150 4 125
      C4 95 1 80 1 58 C1 40 3 22 7 14 C12 4 30 2 50 2 Z"/>
  </g>
  <!-- hood: power-dome creases, vents, fender gills -->
  <g fill="none" stroke="#cfd4da" stroke-width="1.6" stroke-linecap="round">
    <path d="M36 16 C34 40 33 60 32 76"/><path d="M64 16 C66 40 67 60 68 76"/>
  </g>
  <g fill="#17191d">
    <path d="M67 38 L80 42 L79 47 L66 43 Z"/><path d="M33 38 L20 42 L21 47 L34 43 Z"/>
    <path d="M90 64 L94 66 L94 76 L90 74 Z"/><path d="M10 64 L6 66 L6 76 L10 74 Z"/>
  </g>
  <!-- kidney grilles and headlights -->
  <g stroke="${INK}" stroke-width="1.4">
    <rect x="38" y="2.5" width="10.5" height="6" rx="2.2" fill="#0d0f13"/>
    <rect x="51.5" y="2.5" width="10.5" height="6" rx="2.2" fill="#0d0f13"/>
    <path d="M66 6 L86 7.5 Q90 10 91 15 L70 12 Z" fill="#dfe7f0"/>
    <path d="M34 6 L14 7.5 Q10 10 9 15 L30 12 Z" fill="#dfe7f0"/>
  </g>
  <g fill="#ffffff" opacity="0.9"><circle cx="76" cy="10" r="2"/><circle cx="83" cy="11" r="2"/><circle cx="24" cy="10" r="2"/><circle cx="17" cy="11" r="2"/></g>
  <!-- glasshouse: side glass, windscreen, carbon roof with sunroof, rear window -->
  <g stroke="${INK}" stroke-width="1.8" stroke-linejoin="round">
    <path d="M86 82 L92 89 L92 195 L85 203 L82 178 L82 112 Z" fill="${GLASS}"/>
    <path d="M14 82 L8 89 L8 195 L15 203 L18 178 L18 112 Z" fill="${GLASS}"/>
    <path d="M14 82 C35 76 65 76 86 82 L82 112 C62 109 38 109 18 112 Z" fill="url(#e90-glass)"/>
    <path d="M18 112 C38 109 62 109 82 112 L82 178 C62 181 38 181 18 178 Z" fill="#17191d"/>
    <path d="M18 178 C38 181 62 181 82 178 L85 203 C62 207 38 207 15 203 Z" fill="url(#e90-glass)"/>
  </g>
  <rect x="33" y="121" width="34" height="27" rx="3" fill="#2a313c" stroke="#4d5664" stroke-width="1.5"/>
  <g stroke="${INK}" stroke-width="2.4"><path d="M82 146 L92 146"/><path d="M18 146 L8 146"/></g>
  <path d="M22 86 C40 82 52 82 60 83" stroke="#ffffff" stroke-opacity="0.18" stroke-width="3" fill="none" stroke-linecap="round"/>
  <!-- trunk lip spoiler and L-shaped taillights -->
  <path d="M20 238 C40 242 60 242 80 238 L80 241.5 C60 245.5 40 245.5 20 241.5 Z" fill="#17191d"/>
  <g class="tl" stroke="${INK}" stroke-width="1.2">
    <path d="M74 243 C84 243 90 240 93 233 L95.5 236 C93.5 243 86 247.5 76 247.5 Z" fill="#b5121f"/>
    <path d="M26 243 C16 243 10 240 7 233 L4.5 236 C6.5 243 14 247.5 24 247.5 Z" fill="#b5121f"/>
  </g>
</svg>`;

const CSS = `
.car-sprite { width: 46px; height: 96px; pointer-events: none; }
.car-sprite .shadow { position: absolute; inset: 6px 3px 2px; border-radius: 40% / 22%; background: rgba(0, 0, 0, 0.55); filter: blur(5px); transform: translate(2px, 3px); }
.car-sprite svg { position: absolute; inset: 0; width: 100%; height: 100%; overflow: visible; }
.car-sprite .tl path { transition: fill 0.12s; }
.car-sprite.braking .tl path { fill: #ff3346; filter: drop-shadow(0 0 2.5px #ff3346); }
`;

export class CarSprite {
  lngLat: [number, number] = [0, 0];
  /** radians, clockwise from north */
  heading = 0;
  braking = false;
  private el: HTMLDivElement;
  private marker: Marker;

  constructor() {
    if (!document.getElementById('car-sprite-css')) {
      const style = document.createElement('style');
      style.id = 'car-sprite-css';
      style.textContent = CSS;
      document.head.appendChild(style);
    }
    this.el = document.createElement('div');
    this.el.className = 'car-sprite';
    this.el.innerHTML = `<div class="shadow"></div>${SVG}`;
    // Turned in map space but kept facing the screen: lying flat, the steep chase-cam tilt would squash it to half length.
    this.marker = new Marker({ element: this.el, rotationAlignment: 'map', pitchAlignment: 'viewport' }).setLngLat([0, 0]);
  }

  addTo(map: MLMap) {
    this.marker.addTo(map);
    return this;
  }

  update() {
    this.marker.setLngLat(this.lngLat).setRotation((this.heading * 180) / Math.PI);
    this.el.classList.toggle('braking', this.braking);
  }
}
