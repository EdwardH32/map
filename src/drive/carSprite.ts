// The player's car as a top-down sprite, the way Waze draws its car icon: a picture that turns with the heading,
// keeps the same size on screen at every zoom and always draws above buildings.
// The picture is a top-down illustration of a white BMW E90 LCI sedan, keyed off a green background and inlined.
import { Marker, type Map as MLMap } from 'maplibre-gl';

import carUrl from './assets/e90-top.webp?inline';

// The image is 170 × 360 px (mirrors included); taillights sit in its bottom corners.
const CSS = `
.car-sprite { width: 46px; height: 97px; pointer-events: none; }
.car-sprite .shadow { position: absolute; inset: 5% 9% 1%; border-radius: 38% / 18%; background: rgba(0, 0, 0, 0.6); filter: blur(5px); transform: translate(2px, 4px); }
.car-sprite img { position: absolute; inset: 0; width: 100%; height: 100%; user-select: none; -webkit-user-drag: none; }
.car-sprite .brake { position: absolute; top: 92.5%; width: 18%; height: 4.5%; border-radius: 50%; opacity: 0; transition: opacity 0.12s;
  background: radial-gradient(closest-side, #ff6b78, #ff2238 55%, rgba(255, 34, 56, 0)); filter: blur(0.6px); mix-blend-mode: screen; }
.car-sprite .brake.l { left: 13%; } .car-sprite .brake.r { right: 13%; }
.car-sprite.braking .brake { opacity: 1; }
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
    this.el.innerHTML = `<div class="shadow"></div><img src="${carUrl}" alt="" draggable="false"><div class="brake l"></div><div class="brake r"></div>`;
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
