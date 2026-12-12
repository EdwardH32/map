// A little toon-shaded car drawn as a MapLibre custom layer (same look as the town models).
import { MercatorCoordinate, type CustomLayerInterface, type CustomRenderMethodInput, type Map as MLMap } from 'maplibre-gl';
import * as THREE from 'three';

/** Drawn bigger than life so it reads at street zoom; collisions use the real size. */
export const CAR_SCALE = 1.6;

function toonGradient() {
  const data = new Uint8Array([110, 110, 110, 255, 185, 185, 185, 255, 255, 255, 255, 255]);
  const t = new THREE.DataTexture(data, 3, 1, THREE.RGBAFormat);
  t.minFilter = t.magFilter = THREE.NearestFilter;
  t.needsUpdate = true;
  return t;
}

export class CarLayer {
  lngLat: [number, number] = [0, 0];
  /** radians, clockwise from north */
  heading = 0;
  /** front-wheel steer angle in radians (visual only) */
  steer = 0;
  /** wheel spin in radians (visual only) */
  spin = 0;

  private scene = new THREE.Scene();
  private camera = new THREE.Camera();
  private frontWheels: THREE.Object3D[] = [];
  private allWheels: THREE.Mesh[] = [];

  constructor() {
    const grad = toonGradient();
    const toon = (color: string) => new THREE.MeshToonMaterial({ color, gradientMap: grad });
    const edgeMat = new THREE.LineBasicMaterial({ color: '#0b0e15', transparent: true, opacity: 0.35 });
    const car = new THREE.Group();
    // Local frame: x = right, y = forward, z = up, metres.
    const box = (w: number, l: number, h: number, x: number, y: number, z: number, color: string, edges = true) => {
      const g = new THREE.BoxGeometry(w, l, h);
      const m = new THREE.Mesh(g, toon(color));
      m.position.set(x, y, z + h / 2);
      car.add(m);
      if (edges) {
        const e = new THREE.LineSegments(new THREE.EdgesGeometry(g), edgeMat);
        e.position.copy(m.position);
        car.add(e);
      }
      return m;
    };
    box(1.9, 4.4, 0.75, 0, 0, 0.35, '#4285f4'); // body (Google blue)
    box(1.62, 2.2, 0.58, 0, -0.25, 1.1, '#22344a'); // glasshouse
    box(1.66, 1.9, 0.08, 0, -0.3, 1.68, '#e8eaed'); // roof
    box(0.42, 0.06, 0.16, -0.62, 2.2, 0.8, '#fff6c2', false); // headlights
    box(0.42, 0.06, 0.16, 0.62, 2.2, 0.8, '#fff6c2', false);
    box(0.42, 0.06, 0.14, -0.62, -2.23, 0.82, '#ff3b3b', false); // taillights
    box(0.42, 0.06, 0.14, 0.62, -2.23, 0.82, '#ff3b3b', false);

    const wheelGeo = new THREE.CylinderGeometry(0.36, 0.36, 0.28, 14);
    wheelGeo.rotateZ(Math.PI / 2); // axle along x
    const wheelMat = toon('#151821');
    for (const [x, y] of [[-0.92, 1.4], [0.92, 1.4], [-0.92, -1.35], [0.92, -1.35]]) {
      const pivot = new THREE.Group();
      pivot.position.set(x, y, 0.36);
      const w = new THREE.Mesh(wheelGeo, wheelMat);
      pivot.add(w);
      car.add(pivot);
      this.allWheels.push(w);
      if (y > 0) this.frontWheels.push(pivot);
    }
    car.scale.setScalar(CAR_SCALE);
    this.scene.add(car);

    this.scene.add(new THREE.AmbientLight(0xffffff, 1.2));
    const sun = new THREE.DirectionalLight(0xffffff, 1.6);
    sun.position.set(-0.5, 0.8, 1.1);
    this.scene.add(sun);
  }

  layer(id = 'car'): CustomLayerInterface {
    let renderer: THREE.WebGLRenderer | null = null;
    return {
      id,
      type: 'custom',
      renderingMode: '3d',
      onAdd: (m: MLMap, gl: WebGLRenderingContext | WebGL2RenderingContext) => {
        renderer = new THREE.WebGLRenderer({ canvas: m.getCanvas(), context: gl as WebGL2RenderingContext, antialias: true });
        renderer.autoClear = false;
      },
      onRemove: () => {
        renderer?.dispose();
        renderer = null;
      },
      render: (_gl, args: CustomRenderMethodInput) => {
        if (!renderer) return;
        for (const w of this.frontWheels) w.rotation.z = -this.steer;
        for (const w of this.allWheels) w.rotation.x = this.spin;
        const mc = MercatorCoordinate.fromLngLat(this.lngLat, 0);
        const s = mc.meterInMercatorCoordinateUnits();
        // mercator y grows southward: flip y so local +y is north, then turn to the heading.
        const model = new THREE.Matrix4()
          .makeTranslation(mc.x, mc.y, 0)
          .scale(new THREE.Vector3(s, -s, s))
          .multiply(new THREE.Matrix4().makeRotationZ(-this.heading));
        const mvp = new THREE.Matrix4().fromArray(args.defaultProjectionData.mainMatrix as unknown as number[]);
        this.camera.projectionMatrix = mvp.multiply(model);
        this.camera.projectionMatrixInverse.copy(this.camera.projectionMatrix).invert();
        renderer.resetState();
        renderer.render(this.scene, this.camera);
      },
    };
  }
}
