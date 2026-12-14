// The player's car the way Waze draws its arrow and mood cars: a small 3D object lying on the road, drawn by the
// map's own camera so it tilts and foreshortens with the map, scaled with zoom so it stays readable on screen,
// and drawn over buildings. Here it is a "2.5D" slab: the top-down E90 render on the top face, extruded sides below.
import { MercatorCoordinate, type CustomLayerInterface, type CustomRenderMethodInput, type Map as MLMap } from 'maplibre-gl';
import * as THREE from 'three';

import carUrl from './assets/e90-top.webp?inline';

/** Body outline traced from the render's alpha (mirrors left out), in image units: u across, v from rear (0) to front (1). */
const OUTLINE = [0.59,0.9972,0.7257,0.9861,0.8024,0.975,0.8348,0.9639,0.8643,0.9528,0.882,0.9417,0.8968,0.9306,0.9086,0.9194,0.9145,0.9083,0.9174,0.8972,0.9233,0.8861,0.9292,0.875,0.9292,0.8639,0.9322,0.8528,0.9322,0.8417,0.9322,0.8306,0.9322,0.8194,0.9322,0.8083,0.9322,0.7972,0.9322,0.7861,0.9322,0.775,0.9292,0.7639,0.9263,0.7528,0.9233,0.7417,0.9233,0.7306,0.9263,0.7194,0.9292,0.7083,0.9233,0.6972,0.9233,0.6861,0.9233,0.675,0.9263,0.6625,0.9263,0.6514,0.9587,0.6403,0.9521,0.6292,0.9454,0.6181,0.9388,0.6069,0.9322,0.5958,0.9322,0.5847,0.9322,0.5736,0.9322,0.5625,0.9322,0.5514,0.9351,0.5403,0.9351,0.5292,0.9381,0.5181,0.941,0.5069,0.941,0.4958,0.941,0.4847,0.9381,0.4736,0.9351,0.4625,0.9381,0.4514,0.9381,0.4403,0.9381,0.4292,0.9381,0.4181,0.9381,0.4069,0.9351,0.3958,0.9351,0.3847,0.9351,0.3736,0.9351,0.3625,0.9351,0.3514,0.9351,0.3403,0.9351,0.3278,0.9351,0.3167,0.9351,0.3056,0.9351,0.2944,0.9381,0.2833,0.9381,0.2722,0.9381,0.2611,0.941,0.25,0.941,0.2389,0.941,0.2278,0.941,0.2167,0.941,0.2056,0.941,0.1944,0.941,0.1833,0.941,0.1722,0.9381,0.1611,0.9351,0.15,0.9233,0.1389,0.9174,0.1278,0.9115,0.1167,0.9056,0.1056,0.8997,0.0944,0.8938,0.0833,0.8879,0.0722,0.882,0.0611,0.8732,0.05,0.8584,0.0389,0.8378,0.0278,0.7906,0.0167,0.7109,0.0042,0.2861,0.0042,0.2065,0.0167,0.1563,0.0278,0.1386,0.0389,0.1239,0.05,0.115,0.0611,0.1091,0.0722,0.1032,0.0833,0.0973,0.0944,0.0914,0.1056,0.0855,0.1167,0.0796,0.1278,0.0737,0.1389,0.0619,0.15,0.059,0.1611,0.056,0.1722,0.056,0.1833,0.056,0.1944,0.056,0.2056,0.056,0.2167,0.056,0.2278,0.056,0.2389,0.056,0.25,0.056,0.2611,0.059,0.2722,0.059,0.2833,0.059,0.2944,0.0619,0.3056,0.0619,0.3167,0.0619,0.3278,0.0619,0.3403,0.0619,0.3514,0.0619,0.3625,0.0619,0.3736,0.0619,0.3847,0.0619,0.3958,0.0619,0.4069,0.059,0.4181,0.059,0.4292,0.059,0.4403,0.059,0.4514,0.059,0.4625,0.059,0.4736,0.056,0.4847,0.0531,0.4958,0.056,0.5069,0.059,0.5181,0.0619,0.5292,0.0619,0.5403,0.0649,0.5514,0.0649,0.5625,0.0649,0.5736,0.0649,0.5847,0.0678,0.5958,0.0605,0.6069,0.0531,0.6181,0.0457,0.6292,0.0383,0.6403,0.0708,0.6514,0.0708,0.6625,0.0737,0.675,0.0737,0.6861,0.0737,0.6972,0.0678,0.7083,0.0708,0.7194,0.0737,0.7306,0.0737,0.7417,0.0708,0.7528,0.0678,0.7639,0.0649,0.775,0.0649,0.7861,0.0649,0.7972,0.0649,0.8083,0.0649,0.8194,0.0649,0.8306,0.0649,0.8417,0.0649,0.8528,0.0678,0.8639,0.0678,0.875,0.0737,0.8861,0.0796,0.8972,0.0826,0.9083,0.0885,0.9194,0.1003,0.9306,0.1121,0.9417,0.1327,0.9528,0.1622,0.9639,0.1947,0.975,0.2714,0.9861,0.4041,0.9972];
const IMG_ASPECT = 339 / 720; // width / height of the render
const LENGTH = 4.52; // metres, nose to tail (the render is cropped to the car)
const WIDTH = LENGTH * IMG_ASPECT; // image width in metres (body plus mirrors)
const SILL = 0.24; // dark lower band (tyres, sills)
const BODY = 0.62; // painted side above it
/** Size on screen: real size at this zoom, then kept roughly constant as the camera pulls back (like Waze). */
const REF_ZOOM = 19.2;
const BASE_SCALE = 2;

export class Car3D {
  lngLat: [number, number] = [0, 0];
  /** radians, clockwise from north */
  heading = 0;
  braking = false;

  private scene = new THREE.Scene();
  private camera = new THREE.Camera();
  private brakeMat: THREE.MeshBasicMaterial;
  private texture: THREE.Texture;

  constructor() {
    const shape = new THREE.Shape();
    for (let i = 0; i < OUTLINE.length; i += 2) {
      const [u, v] = [OUTLINE[i], OUTLINE[i + 1]];
      if (i === 0) shape.moveTo(u, v);
      else shape.lineTo(u, v);
    }
    shape.closePath();

    // Everything is built in image units (u, v, z) and scaled to metres by the group, so the top cap's
    // default UVs (= shape x, y) line up with the picture exactly.
    const car = new THREE.Group();
    car.scale.set(WIDTH, LENGTH, 1);
    car.position.set(-WIDTH / 2, -LENGTH / 2, 0);

    this.texture = new THREE.TextureLoader().load(carUrl);
    this.texture.colorSpace = THREE.SRGBColorSpace;
    const top = new THREE.MeshBasicMaterial({ map: this.texture });
    const paint = new THREE.MeshLambertMaterial({ color: '#e9ecef' });
    const sill = new THREE.MeshLambertMaterial({ color: '#15181e' });

    const body = new THREE.ExtrudeGeometry(shape, { depth: BODY, bevelEnabled: false, curveSegments: 1 });
    body.translate(0, 0, SILL);
    const bodyMesh = new THREE.Mesh(body, [top, paint]); // group 0 = caps (top shows the render), group 1 = sides
    const lower = new THREE.ExtrudeGeometry(shape, { depth: SILL, bevelEnabled: false, curveSegments: 1 });
    const lowerMesh = new THREE.Mesh(lower, sill);
    lowerMesh.scale.set(0.985, 0.99, 1); // tuck the sill in a little
    lowerMesh.position.set(0.0075, 0.005, 0);

    // Crisp dark outline round the top edge, like the rest of the map's line work.
    const ring = new THREE.BufferGeometry().setFromPoints(
      Array.from({ length: OUTLINE.length / 2 + 1 }, (_, k) => {
        const i = (k % (OUTLINE.length / 2)) * 2;
        return new THREE.Vector3(OUTLINE[i], OUTLINE[i + 1], SILL + BODY + 0.002);
      }),
    );
    const outline = new THREE.Line(ring, new THREE.LineBasicMaterial({ color: '#12161f', transparent: true, opacity: 0.8 }));

    // Brake lights: two glowing patches over the taillights, on top of the picture.
    this.brakeMat = new THREE.MeshBasicMaterial({ color: '#ff2a3d', transparent: true, opacity: 0, depthWrite: false });
    for (const u of [0.22, 0.78]) {
      const g = new THREE.CircleGeometry(0.075, 20);
      g.scale(1, 0.4 * IMG_ASPECT * 1.0, 1);
      const m = new THREE.Mesh(g, this.brakeMat);
      m.position.set(u, 0.05, SILL + BODY + 0.004);
      car.add(m);
    }

    car.add(bodyMesh, lowerMesh, outline);

    // Soft contact shadow, a little offset away from the sun.
    const c = document.createElement('canvas');
    c.width = 64; c.height = 128;
    const ctx = c.getContext('2d')!;
    // Elliptical blob that reaches full transparency inside the canvas edges (no hard rectangle).
    ctx.setTransform(1, 0, 0, 2, 0, 0);
    const grad = ctx.createRadialGradient(32, 32, 4, 32, 32, 31);
    grad.addColorStop(0, 'rgba(0,0,0,0.55)');
    grad.addColorStop(0.6, 'rgba(0,0,0,0.35)');
    grad.addColorStop(1, 'rgba(0,0,0,0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, 64, 64);
    const shadow = new THREE.Mesh(
      new THREE.PlaneGeometry(WIDTH * 1.25, LENGTH * 1.18),
      new THREE.MeshBasicMaterial({ map: new THREE.CanvasTexture(c), transparent: true, depthWrite: false }),
    );
    shadow.position.set(0.35, -0.3, 0.01);
    shadow.renderOrder = -1;

    this.scene.add(shadow, car);
    this.scene.add(new THREE.AmbientLight(0xffffff, 1.6));
    const sun = new THREE.DirectionalLight(0xffffff, 1.8);
    sun.position.set(-0.45, 0.7, 1.25);
    this.scene.add(sun);
  }

  layer(id = 'car'): CustomLayerInterface {
    let renderer: THREE.WebGLRenderer | null = null;
    let map: MLMap | null = null;
    return {
      id,
      type: 'custom',
      renderingMode: '3d',
      onAdd: (m: MLMap, gl: WebGLRenderingContext | WebGL2RenderingContext) => {
        map = m;
        renderer = new THREE.WebGLRenderer({ canvas: m.getCanvas(), context: gl as WebGL2RenderingContext, antialias: true });
        renderer.autoClear = false;
        this.texture.anisotropy = renderer.capabilities.getMaxAnisotropy();
      },
      onRemove: () => {
        renderer?.dispose();
        renderer = null;
      },
      render: (gl, args: CustomRenderMethodInput) => {
        if (!renderer || !map) return;
        this.brakeMat.opacity += ((this.braking ? 0.85 : 0) - this.brakeMat.opacity) * 0.35;
        const mc = MercatorCoordinate.fromLngLat(this.lngLat, 0);
        const zoomScale = BASE_SCALE * Math.min(10, Math.max(1, 2 ** (REF_ZOOM - map.getZoom())));
        const s = mc.meterInMercatorCoordinateUnits() * zoomScale;
        // mercator y grows southward: flip y so local +y is north, then turn to the heading.
        const model = new THREE.Matrix4()
          .makeTranslation(mc.x, mc.y, 0)
          .scale(new THREE.Vector3(s, -s, s))
          .multiply(new THREE.Matrix4().makeRotationZ(-this.heading));
        const mvp = new THREE.Matrix4().fromArray(args.defaultProjectionData.mainMatrix as unknown as number[]);
        this.camera.projectionMatrix = mvp.multiply(model);
        this.camera.projectionMatrixInverse.copy(this.camera.projectionMatrix).invert();
        renderer.resetState();
        // Over the buildings: start from a clear depth buffer so only the car occludes itself.
        gl.clear(gl.DEPTH_BUFFER_BIT);
        renderer.render(this.scene, this.camera);
      },
    };
  }
}
