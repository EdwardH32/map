// Detailed 3D town models (built by tools/town-model) rendered with three.js inside MapLibre.
// Cartoon look: toon-shaded walls, coloured pitched roofs, dark outlines on every edge.
import * as THREE from 'three';
import type { CustomLayerInterface, CustomRenderMethodInput, Map as MLMap } from 'maplibre-gl';

import type { TownIndexEntry } from './townIndex';

type Theme = 'night' | 'day';

interface Palette {
  /** house siding colours, one picked per building */
  walls: string[];
  /** larger / commercial buildings */
  wallCommercial: string;
  glass: string;
  /** lit windows at night (emissive) */
  lit: string;
  flatRoof: string;
  roofs: string[];
  edge: string;
  edgeOpacity: number;
}

const PALETTE: Record<Theme, Palette> = {
  day: {
    // New England siding: white, cream, grey, butter, pale blue, blush
    walls: ['#f6f3ec', '#ece5d3', '#dde3ea', '#f2e6c6', '#d3e0e9', '#efdfd8'],
    wallCommercial: '#e4e1da',
    glass: '#7d8ea6',
    lit: '#000000',
    flatRoof: '#d3d7dd',
    roofs: ['#6f7b8c', '#5a6472', '#b0634e', '#8c6a55', '#5f7b6c', '#77869e'],
    edge: '#5b6270',
    edgeOpacity: 0.5,
  },
  night: {
    walls: ['#4b5674', '#46506a', '#525c77', '#4f566b', '#465673', '#545a70'],
    wallCommercial: '#434d66',
    glass: '#232a3b',
    lit: '#ffc66b',
    flatRoof: '#39425a',
    roofs: ['#3a4459', '#30384a', '#5c413b', '#514339', '#364a4a', '#424c64'],
    edge: '#10141e',
    edgeOpacity: 0.85,
  },
};

/** Walls: per-building siding colour, windows laid out per floor (some lit at night), darker near the ground. */
const WALL_VERT = ['#include <common>', '#include <common>\nattribute vec4 wall;\nvarying vec4 vWall;', '#include <begin_vertex>', '#include <begin_vertex>\nvWall = wall;'];
const WALL_FRAG_HEAD = `#include <common>
varying vec4 vWall;
uniform vec3 uWallPal[6];
uniform vec3 uWallCom;
uniform vec3 uGlass;
uniform vec3 uLit;
uniform float uNight;
float hash12(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * .1031); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.x + p3.y) * p3.z); }`;
const WALL_FRAG_COLOR = `#include <color_fragment>
float wSeed = fract(vWall.w);
// The seed is the same at every vertex but interpolation jitters its last bits: round it before hashing.
float wKey = floor(wSeed * 997.0 + 0.5);
bool wHouse = vWall.w >= 2.0;
float wu = vWall.x, wv = vWall.y, wTop = vWall.z;
vec3 wBase = wHouse ? uWallPal[int(floor(wSeed * 6.0))] : uWallCom;
float floorH = wHouse ? 2.8 : 3.6;
float bayW = wHouse ? 3.0 : 2.3;
float fx = fract(wu / bayW), fy = fract(wv / floorH);
vec2 cell = vec2(floor(wu / bayW), floor(wv / floorH));
float px = max(fwidth(wu), fwidth(wv));
float detail = 1.0 - smoothstep(0.18, 0.5, px); // fade windows out where they'd shimmer
float mx = wHouse ? 0.3 : 0.1;
float win = step(mx, fx) * step(fx, 1.0 - mx) * step(wHouse ? 0.32 : 0.26, fy) * step(fy, wHouse ? 0.74 : 0.84);
win *= step(0.9, wv) * step(wv, wTop - 0.45);
if (wHouse) win *= step(0.2, hash12(cell + vec2(wKey * 0.917, wKey * 0.533)));
win *= detail;
float lit = uNight * step(0.6, hash12(vec2(cell.x * 1.7 + wKey * 0.37, cell.y + 3.0 + wKey * 0.11)));
vec3 wCol = wBase;
wCol *= mix(0.72, 1.0, smoothstep(0.0, 1.8, wv));
wCol *= 1.0 - 0.16 * step(wTop - 0.3, wv) * step(0.2, wTop);
wCol = mix(wCol, uGlass, win);
diffuseColor.rgb = wCol;`;
const WALL_FRAG_EMISSIVE = `#include <emissivemap_fragment>
totalEmissiveRadiance += uLit * win * lit;`;

/** Roofs: thin shingle courses on pitched roofs (contours of height run parallel to the eaves). */
const ROOF_VERT = ['#include <common>', '#include <common>\nvarying float vZ;\nvarying float vNz;', '#include <begin_vertex>', '#include <begin_vertex>\nvZ = position.z;\nvNz = normal.z;'];
const ROOF_FRAG_HEAD = '#include <common>\nvarying float vZ;\nvarying float vNz;';
const ROOF_FRAG_COLOR = `#include <color_fragment>
float pitched = 1.0 - step(0.985, abs(vNz));
float rDet = 1.0 - smoothstep(0.05, 0.14, fwidth(vZ));
float course = 1.0 - step(0.16, fract(vZ / 0.24));
diffuseColor.rgb *= 1.0 - 0.13 * pitched * rDet * course;`;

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
  /** per wall vertex: u along the wall (m), height (m), wall top here (m), seed + 2·isHouse */
  wallAttr: number[];
  roofPos: number[];
  roofNrm: number[];
  roofPal: number[];
  edge: number[];
}

const newBuilder = (): Builder => ({ wallPos: [], wallNrm: [], wallAttr: [], roofPos: [], roofNrm: [], roofPal: [], edge: [] });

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
  /** rings of building i (one per wing, plus holes): ringOff[i] .. ringOff[i+1] index into ringStart */
  ringOff: Uint32Array;
  /** points of ring r: ring[ringStart[r]*2 .. ringStart[r+1]*2) as x,y pairs */
  ringStart: Uint32Array;
  ring: Float32Array;
  /** per ring point: 1 if the wall from this point to the next is inside the building (where wings meet) */
  inner: Uint8Array;
}

function parse(buf: ArrayBuffer): { chunks: Map<string, Builder>; info: BuildingInfo } {
  const dv = new DataView(buf);
  const magic = String.fromCharCode(dv.getUint8(0), dv.getUint8(1), dv.getUint8(2), dv.getUint8(3));
  if (magic !== 'RMB1' && magic !== 'RMB2') throw new Error('Not a town model file');
  const hasEdgeFlags = magic === 'RMB2';
  const count = dv.getUint32(4, true);
  // true metres per web-mercator metre at the model's latitude (for window spacing)
  const sc = Math.cos(2 * Math.atan(Math.exp(dv.getFloat64(16, true) / 6378137)) - Math.PI / 2);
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
    ringStart: new Uint32Array(0),
    ring: new Float32Array(0),
    inner: new Uint8Array(0),
  };
  const ringXY: number[] = [];
  const ringStarts: number[] = [0];
  const innerFlags: number[] = [];
  let ringCount = 0;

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
    const inner: number[][] = rings.map((r) => r.map(() => 0));
    if (hasEdgeFlags) for (const f of inner) for (let i = 0; i < f.length; i++, o++) f[i] = dv.getUint8(o) & 1;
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
    // Area-weighted centroid over all wings (signed areas: holes subtract).
    let cxA = 0, cyA = 0, aSum = 0;
    rings.forEach((r, ri) => {
      let a2 = 0, sx = 0, sy = 0;
      for (let i = 0; i < r.length; i++) {
        const p = r[i], q = r[(i + 1) % r.length];
        const cr = vx[p] * vy[q] - vx[q] * vy[p];
        a2 += cr;
        sx += (vx[p] + vx[q]) * cr;
        sy += (vy[p] + vy[q]) * cr;
        ringXY.push(vx[p], vy[p]);
        innerFlags.push(inner[ri][i]);
      }
      if (Math.abs(a2) > 1e-9) {
        cxA += sx / 3;
        cyA += sy / 3;
        aSum += a2;
      }
      ringCount++;
      ringStarts.push(ringXY.length / 2);
    });
    info.cx[b] = aSum ? cxA / aSum : ax / 10;
    info.cy[b] = aSum ? cyA / aSum : ay / 10;
    info.area[b] = Math.abs(aSum) / 2;
    info.ringOff[b + 1] = ringCount;

    // Walls: one quad per ring edge, from the ground to the roof line.
    const wSeed = (Math.imul(b + 7, 2246822519) >>> 0) / 4294967296;
    const wTag = Math.min(wSeed, 0.999) + ((flags & 1) !== 0 ? 2 : 0);
    for (const [ri, r] of rings.entries()) {
      const n = r.length;
      const inn = inner[ri];
      let uAcc = 0;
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
        const ua = uAcc, uc = uAcc + len * sc;
        uAcc = uc;
        B.wallAttr.push(
          ua, 0, vz[a], wTag, uc, 0, vz[c], wTag, uc, vz[c], vz[c], wTag,
          ua, 0, vz[a], wTag, uc, vz[c], vz[c], wTag, ua, vz[a], vz[a], wTag,
        );
        // Outline: roof line along the top of every wall (not where two wings of one building meet).
        if (!inn[i]) B.edge.push(vx[a], vy[a], vz[a], vx[c], vy[c], vz[c]);
        // Outline: vertical corner where the wall turns sharply.
        const prev = r[(i - 1 + n) % n];
        const px = vx[a] - vx[prev];
        const py = vy[a] - vy[prev];
        const cos = (px * dx + py * dy) / ((Math.hypot(px, py) || 1) * len);
        if (cos < 0.9 && !inn[i] && !inn[(i - 1 + n) % n]) B.edge.push(vx[a], vy[a], 0, vx[a], vy[a], vz[a]);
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
  info.ringStart = Uint32Array.from(ringStarts);
  info.inner = Uint8Array.from(innerFlags);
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
  /** clip-space matrix for model-local coordinates from the last frame drawn (for screen-space labels) */
  readonly lastMVP = new THREE.Matrix4();
  private uniforms = {
    uWallPal: { value: Array.from({ length: 6 }, () => new THREE.Color()) },
    uWallCom: { value: new THREE.Color() },
    uGlass: { value: new THREE.Color() },
    uLit: { value: new THREE.Color() },
    uNight: { value: 0 },
  };

  constructor(entry: TownIndexEntry, buf: ArrayBuffer, theme: Theme) {
    this.entry = entry;
    this.theme = theme;
    const grad = toonGradient();
    this.wallMat = new THREE.MeshToonMaterial({ gradientMap: grad, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
    this.wallMat.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, this.uniforms);
      sh.vertexShader = sh.vertexShader.replace(WALL_VERT[0], WALL_VERT[1]).replace(WALL_VERT[2], WALL_VERT[3]);
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', WALL_FRAG_HEAD)
        .replace('#include <color_fragment>', WALL_FRAG_COLOR)
        .replace('#include <emissivemap_fragment>', WALL_FRAG_EMISSIVE);
    };
    this.roofMat = new THREE.MeshToonMaterial({ gradientMap: grad, vertexColors: true, polygonOffset: true, polygonOffsetFactor: 1, polygonOffsetUnits: 1 });
    this.roofMat.onBeforeCompile = (sh) => {
      sh.vertexShader = sh.vertexShader.replace(ROOF_VERT[0], ROOF_VERT[1]).replace(ROOF_VERT[2], ROOF_VERT[3]);
      sh.fragmentShader = sh.fragmentShader.replace('#include <common>', ROOF_FRAG_HEAD).replace('#include <color_fragment>', ROOF_FRAG_COLOR);
    };
    this.edgeMat = new THREE.LineBasicMaterial({ transparent: true });

    const parsed = parse(buf);
    this.info = parsed.info;
    for (const B of parsed.chunks.values()) {
      const wg = new THREE.BufferGeometry();
      wg.setAttribute('position', new THREE.Float32BufferAttribute(B.wallPos, 3));
      wg.setAttribute('normal', new THREE.Float32BufferAttribute(B.wallNrm, 3));
      wg.setAttribute('wall', new THREE.Float32BufferAttribute(B.wallAttr, 4));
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
    p.walls.forEach((c, i) => this.uniforms.uWallPal.value[i].set(c));
    this.uniforms.uWallCom.value.set(p.wallCommercial);
    this.uniforms.uGlass.value.set(p.glass);
    this.uniforms.uLit.value.set(p.lit);
    this.uniforms.uNight.value = theme === 'night' ? 1 : 0;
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
        this.lastMVP.copy(this.camera.projectionMatrix);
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
