// The player's car as a 2D sprite, the way Waze draws its car: a picture of the car seen from above and slightly
// behind (about 30° off vertical), turned with the heading, the same size on screen at every zoom and drawn above
// buildings. Top-down camera mode swaps to a straight overhead picture. Both are keyed off green and inlined.
import { Marker, type Map as MLMap } from 'maplibre-gl';

import chaseUrl from './assets/e90-chase.webp?inline';
import topUrl from './assets/e90-top.webp?inline';

// chase picture 456 × 720 px, top picture 339 × 720 px; brake-glow boxes sit over each one's taillights.
const CSS = `
.car-sprite { width: 64px; height: 101px; pointer-events: none; }
.car-sprite.top { width: 46px; height: 97px; }
.car-sprite .shadow { position: absolute; inset: 4% 8% 2%; border-radius: 40% / 20%; background: rgba(0, 0, 0, 0.6); filter: blur(6px); transform: translate(2px, 4px); }
.car-sprite img { position: absolute; inset: 0; width: 100%; height: 100%; user-select: none; -webkit-user-drag: none; }
.car-sprite .img-top, .car-sprite.top .img-chase { display: none; }
.car-sprite.top .img-top { display: block; }
.car-sprite .brake { position: absolute; border-radius: 50%; opacity: 0; transition: opacity 0.12s; mix-blend-mode: screen;
  background: radial-gradient(closest-side, #ff8a94, #ff2238 55%, rgba(255, 34, 56, 0)); }
.car-sprite .brake.l { left: 4%; top: 76%; width: 24%; height: 9%; }
.car-sprite .brake.r { right: 4%; top: 76%; width: 24%; height: 9%; }
.car-sprite.top .brake { top: 92.5%; width: 18%; height: 4.5%; }
.car-sprite.top .brake.l { left: 13%; } .car-sprite.top .brake.r { right: 13%; }
.car-sprite.braking .brake { opacity: 1; }
`;

export class CarSprite {
  lngLat: [number, number] = [0, 0];
  /** radians, clockwise from north */
  heading = 0;
  braking = false;
  /** camera looking straight down: use the overhead picture */
  topDown = false;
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
    this.el.innerHTML =
      `<div class="shadow"></div><img class="img-chase" src="${chaseUrl}" alt="" draggable="false">` +
      `<img class="img-top" src="${topUrl}" alt="" draggable="false"><div class="brake l"></div><div class="brake r"></div>`;
    // Turned in map space, kept facing the screen (the picture already carries the camera tilt).
    this.marker = new Marker({ element: this.el, rotationAlignment: 'map', pitchAlignment: 'viewport' }).setLngLat([0, 0]);
  }

  addTo(map: MLMap) {
    this.marker.addTo(map);
    return this;
  }

  update() {
    this.marker.setLngLat(this.lngLat).setRotation((this.heading * 180) / Math.PI);
    this.el.classList.toggle('braking', this.braking);
    this.el.classList.toggle('top', this.topDown);
  }
}
