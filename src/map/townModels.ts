// Detailed 3D town models (built by tools/town-model) rendered with three.js inside MapLibre.
// Cartoon look: toon-shaded walls, coloured pitched roofs, dark outlines on every edge.
import * as THREE from 'three';
import type { CustomLayerInterface, CustomRenderMethodInput, Map as MLMap } from 'maplibre-gl';

import type { TownIndexEntry } from './townIndex';

type Theme = 'night' | 'day';

const PALETTE: Record<Theme, { wall: string; flatRoof: string; roofs: string[]; edge: string; edgeOpacity: number }> = {
  day: {
    wall: '#f4f1ea',
    flatRoof: '#d7dbe1',
    roofs: ['#8f98a6', '#7d8590', '#a2846f', '#b0766a', '#6f7a8a', '#9b9182'],
    edge: '#6b7280',
    edgeOpacity: 0.55,
  },
  night: {
    wall: '#46516d',
    flatRoof: '#3a445e',
    roofs: ['#2c3448', '#333a4c', '#4a3d3a', '#57403c', '#2f3b55', '#3f3c44'],
    edge: '#10141e',
    edgeOpacity: 0.85,
  },
};

const C = 2 * Math.PI * 6378137; // web-mercator world size in metres
const CHUNK = 1200; // metres per render chunk (frustum culling unit)

interface Chunk {
  walls: THREE.Mesh;
  roofs: THREE.Mesh;
  edges: THREE.LineSegments;
  roofPalette: Uint8Array; // palette index per roof vertex (255 = flat roof)
}

/* ------------------------------------------------------------------------------------ */
/* Binary parsing → geometry                                                            */
/* ------------------------------------------------------------------------------------ */

interface Builder {
  wallPos: number[];
  wallNrm: number[];
  roofPos: number[];
  roofNrm: number[];
  roofPal: number[];
  edge: number[];
}

const newBuilder = (): Builder => ({ wallPos: [], wallNrm: [], roofPos: [], roofNrm: [], roofPal: [], edge: [] });

export const ROOF_NAMES = ['flat', 'gable', 'hip', 'cross-gable'] as const;

/** Per-building metadata, in file order. Coordinates are web-mercator metres relative to the town origin. */
export interface BuildingInfo {
  count: number;
  cx: Float32Array;
  cy: Float32Array;
  /** footprint area in web-mercator m² (multiply by cos²(lat) for true m²) */
  area: Float32Array;
  height: Float32Array;
  kind: Uint8Array;
  /** bit 0: house-sized, bit 1: height measured from LiDAR */
  flags: Uint8Array;
  /** outer footprint ring of building i: ring[ringOff[i]*2 .. ringOff[i+1]*2) as x,y pairs */
  ringOff: Uint32Array;
  ring: Float32Array;
}

function parse(buf: ArrayBuffer): { chunks: Map<string, Builder>; info: BuildingInfo } {
  const dv = new DataView(buf);
  if (String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3)) !== 'RMB1') {
    throw new Error('Not a town model file');
  }
  const count = dv.getUint32(4, true);
  let o = 4 + 4 + 16;
  const chunks = new Map<string, Builder>();

  const vx: number[] = [];
  const vy: number[] = [];
  const vz: number[] = [];

  const info: BuildingInfo = {
    count,
    cx: new Float32Array(count),
    cy: new Float32Array(count),
    area: new Float32Array(count),
    height: new Float32Array(count),
    kind: new Uint8Array(count),
    flags: new Uint8Array(count),
    ringOff: new Uint32Array(count + 1),
    ring: new Float32Array(0),
  };
  const ringXY: number[] = [];

  for (let b = 0; b < count; b++) {
    const kind = dv.getUint8(o);
    const flags = dv.getUint8(o + 1);
    const nV = dv.getUint16(o + 2, true);
    const nT = dv.getUint16(o + 4, true);
    const nR = dv.getUint16(o + 6, true);
    o += 8;
    const ringLens: number[] = [];
    for (let i = 0; i < nR; i++, o += 2) ringLens.push(dv.getUint16(o, true));
    const ax = dv.getInt32(o, true);
    const ay = dv.getInt32(o + 4, true);
    o += 8;
    vx.length = vy.length = vz.length = 0;
    for (let i = 0; i < nV; i++, o += 6) {
      vx.push((ax + dv.getInt16(o, true)) / 10);
      vy.push((ay + dv.getInt16(o + 2, true)) / 10);
      vz.push(dv.getUint16(o + 4, true) / 10);
    }
    const rings: number[][] = [];
    for (const len of ringLens) {
      const r: number[] = [];
      for (let i = 0; i < len; i++, o += 2) r.push(dv.getUint16(o, true));
      rings.push(r);
    }
    const tris: number[] = [];
    for (let i = 0; i < nT * 3; i++, o += 2) tris.push(dv.getUint16(o, true));

    const key = `${Math.floor(ax / 10 / CHUNK)}:${Math.floor(ay / 10 / CHUNK)}`;
    let B = chunks.get(key);
    if (!B) chunks.set(key, (B = newBuilder()));

    // Pick a roof colour: flat roofs grey; pitched roofs vary per building.
    const pal = kind === 0 ? 255 : (Math.imul(b, 2654435761) >>> 0) % 6;

    // Metadata for inspection tools (drive / QC mode).
    info.kind[b] = kind;
    info.flags[b] = flags;
    let top = 0;
    for (let i = 0; i < nV; i++) top = Math.max(top, vz[i]);
    info.height[b] = top;
    const outer = rings[0] ?? [];
    let sx = 0, sy = 0, a2 = 0;
    for (let i = 0; i < outer.length; i++) {
      const p = outer[i], q = outer[(i + 1) % outer.length];
      sx += vx[p]; sy += vy[p];
      a2 += vx[p] * vy[q] - vx[q] * vy[p];
      ringXY.push(vx[p], vy[p]);
    }
    info.cx[b] = outer.length ? sx / outer.length : ax / 10;
    info.cy[b] = outer.length ? sy / outer.length : ay / 10;
    info.area[b] = Math.abs(a2) / 2;
    info.ringOff[b + 1] = info.ringOff[b] + outer.length;

    // Walls: one quad per ring edge, from the ground to the roof line.
    for (const r of rings) {
      const n = r.length;
      for (let i = 0; i < n; i++) {
        const a = r[i];
        const c = r[(i + 1) % n];
        const dx = vx[c] - vx[a];
        const dy = vy[c] - vy[a];
        const len = Math.hypot(dx, dy) || 1;
        const nx = dy / len;
        const ny = -dx / len;
        const p = [
          vx[a], vy[a], 0, vx[c], vy[c], 0, vx[c], vy[c], vz[c],
          vx[a], vy[a], 0, vx[c], vy[c], vz[c], vx[a], vy[a], vz[a],
        ];
        B.wallPos.push(...p);
        for (let k = 0; k < 6; k++) B.wallNrm.push(nx, ny, 0);
        // Outline: roof line along the top of every wall.
        B.edge.push(vx[a], vy[a], vz[a], vx[c], vy[c], vz[c]);
        // Outline: vertical corner where the wall turns sharply.
        const prev = r[(i - 1 + n) % n];
        const px = vx[a] - vx[prev];
        const py = vy[a] - vy[prev];
        const cos = (px * dx + py * dy) / ((Math.hypot(px, py) || 1) * len);
        if (cos < 0.9) B.edge.push(vx[a], vy[a], 0, vx[a], vy[a], vz[a]);
      }
    }

    // Roof triangles (already split along ridges/hips by the pipeline, so each one is planar).
    const tnx: number[] = [];
    const tny: number[] = [];
    const tnz: number[] = [];
    for (let t = 0; t < tris.length; t += 3) {
      let i0 = tris[t];
      let i1 = tris[t + 1];
      const i2 = tris[t + 2];
      const ux = vx[i1] - vx[i0], uy = vy[i1] - vy[i0], uz = vz[i1] - vz[i0];
      const wx = vx[i2] - vx[i0], wy = vy[i2] - vy[i0], wz = vz[i2] - vz[i0];
      let nx = uy * wz - uz * wy;
      let ny = uz * wx - ux * wz;
      let nz = ux * wy - uy * wx;
      if (nz < 0) {
        [i0, i1] = [i1, i0];
        nx = -nx; ny = -ny; nz = -nz;
      }
      const l = Math.hypot(nx, ny, nz) || 1;
      nx /= l; ny /= l; nz /= l;
      tnx.push(nx); tny.push(ny); tnz.push(nz);
      for (const i of [i0, i1, i2]) {
        B.roofPos.push(vx[i], vy[i], vz[i]);
        B.roofNrm.push(nx, ny, nz);
        B.roofPal.push(pal);
      }
    }

    // Outline: roof creases (ridges, hips) = edges between triangles that aren't coplanar.
    if (kind !== 0) {
      const seen = new Map<string, number>();
      for (let t = 0; t < tris.length; t += 3) {
        const tri = t / 3;
        for (let e = 0; e < 3; e++) {
          const a = tris[t + e];
          const c = tris[t + ((e + 1) % 3)];
          const k = a < c ? `${a}_${c}` : `${c}_${a}`;
          const other = seen.get(k);
          if (other === undefined) {
            seen.set(k, tri);
          } else {
            const dot = tnx[tri] * tnx[other] + tny[tri] * tny[other] + tnz[tri] * tnz[other];
            if (dot < 0.985) B.edge.push(vx[a], vy[a], vz[a], vx[c], vy[c], vz[c]);
          }
        }
      }
    }
  }
  info.ring = Float32Array.from(ringXY);
  return { chunks, info };
}

/* ------------------------------------------------------------------------------------ */
/* The MapLibre custom layer                                                            */
/* ------------------------------------------------------------------------------------ */

function toonGradient() {
  const data = new Uint8Array([90, 90, 90, 255, 170, 170, 170, 255, 255, 255, 255, 255]);
  const t = new THREE.DataTexture(data, 3, 1, THREE.RGBAFormat);
  t.minFilter = t.magFilter = THREE.NearestFilter;
  t.needsUpdate = true;
  return t;
}

export class TownModel {
  readonly entry: TownIndexEntry;
  private scene = new THREE.Scene();
  private camera = new THREE.Camera();
  private chunks: Chunk[] = [];
  private wallMat: THREE.MeshToonMaterial;
  private roofMat: THREE.MeshToonMaterial;
  private edgeMat: THREE.LineBasicMaterial;
  private model = new THREE.Matrix4();
  private theme: Theme;
  readonly info: BuildingInfo;

  constructor(entry: TownIndexEntry, buf: ArrayBuffer, theme: Theme) {
    this.entry = entry;
    this.theme = theme;
    const grad = toonGradient();
    this.wallMat = new THREE.MeshToonMaterial({ gradientMap: grad, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
    this.roofMat = new THREE.MeshToonMaterial({ gradientMap: grad, vertexColors: true, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
    this.edgeMat = new THREE.LineBasicMaterial({ transparent: true });

    const parsed = parse(buf);
    this.info = parsed.info;
    for (const B of parsed.chunks.values()) {
      const wg = new THREE.BufferGeometry();
      wg.setAttribute('position', new THREE.Float32BufferAttribute(B.wallPos, 3));
      wg.setAttribute('normal', new THREE.Float32BufferAttribute(B.wallNrm, 3));
      const rg = new THREE.BufferGeometry();
      rg.setAttribute('position', new THREE.Float32BufferAttribute(B.roofPos, 3));
      rg.setAttribute('normal', new THREE.Float32BufferAttribute(B.roofNrm, 3));
      rg.setAttribute('color', new THREE.Float32BufferAttribute(new Float32Array(B.roofPos.length), 3));
      const eg = new THREE.BufferGeometry();
      eg.setAttribute('position', new THREE.Float32BufferAttribute(B.edge, 3));
      for (const g of [wg, rg, eg]) g.computeBoundingSphere();
      const chunk: Chunk = {
        walls: new THREE.Mesh(wg, this.wallMat),
        roofs: new THREE.Mesh(rg, this.roofMat),
        edges: new THREE.LineSegments(eg, this.edgeMat),
        roofPalette: Uint8Array.from(B.roofPal),
      };
      this.scene.add(chunk.walls, chunk.roofs, chunk.edges);
      this.chunks.push(chunk);
    }

    this.scene.add(new THREE.AmbientLight(0xffffff, 1.1));
    const sun = new THREE.DirectionalLight(0xffffff, 1.6);
    sun.position.set(-0.5, 0.8, 1.1); // from the north-west, high up (east, north, up)
    this.scene.add(sun);

    // Local frame: x = web-mercator metres east, y = metres north, z = true metres up.
    const [ox, oy] = entry.origin3857;
    const lat = (2 * Math.atan(Math.exp(oy / 6378137)) - Math.PI / 2);
    const sxy = 1 / C;
    const sz = 1 / (C * Math.cos(lat));
    this.model.makeTranslation(ox / C + 0.5, 0.5 - oy / C, 0).scale(new THREE.Vector3(sxy, -sxy, sz));

    this.setTheme(theme, true);
  }

  setTheme(theme: Theme, force = false) {
    if (theme === this.theme && !force) return;
    this.theme = theme;
    const p = PALETTE[theme];
    this.wallMat.color.set(p.wall);
    this.edgeMat.color.set(p.edge);
    this.edgeMat.opacity = p.edgeOpacity;
    const roofCols = p.roofs.map((c) => new THREE.Color(c));
    const flat = new THREE.Color(p.flatRoof);
    for (const ch of this.chunks) {
      const attr = ch.roofs.geometry.getAttribute('color') as THREE.BufferAttribute;
      const arr = attr.array as Float32Array;
      for (let i = 0; i < ch.roofPalette.length; i++) {
        const c = ch.roofPalette[i] === 255 ? flat : roofCols[ch.roofPalette[i]];
        arr[i * 3] = c.r; arr[i * 3 + 1] = c.g; arr[i * 3 + 2] = c.b;
      }
      attr.needsUpdate = true;
    }
  }

  /** A MapLibre custom layer that draws this model. Safe to re-create after a style change. */
  layer(id: string): CustomLayerInterface {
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
      },
      onRemove: () => {
        renderer?.dispose();
        renderer = null;
      },
      render: (_gl, args: CustomRenderMethodInput) => {
        if (!renderer || !map) return;
        const mvp = new THREE.Matrix4().fromArray(args.defaultProjectionData.mainMatrix as unknown as number[]);
        this.camera.projectionMatrix = mvp.multiply(this.model);
        this.camera.projectionMatrixInverse.copy(this.camera.projectionMatrix).invert();
        renderer.resetState();
        renderer.render(this.scene, this.camera);
      },
    };
  }
}

/* ------------------------------------------------------------------------------------ */
/* Loader                                                                               */
/* ------------------------------------------------------------------------------------ */

export async function loadTownModel(entry: TownIndexEntry, theme: Theme): Promise<TownModel> {
  const res = await fetch(`${import.meta.env.BASE_URL}models/${entry.file}`);
  if (!res.ok) throw new Error(`Model ${entry.slug} failed to load (${res.status})`);
  // Hosts that only serve text can carry the model as base64 (*.b64.txt).
  if (entry.file.endsWith('.b64.txt')) {
    const bin = atob((await res.text()).trim());
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
    return new TownModel(entry, bytes.buffer, theme);
  }
  return new TownModel(entry, await res.arrayBuffer(), theme);
}
