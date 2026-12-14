#!/usr/bin/env python3
"""
Build a detailed 3D building model of one town from open data.

  footprints : Overture Maps buildings (mostly OpenStreetMap), read straight from S3
  heights    : USGS 3DEP airborne LiDAR (Entwine Point Tiles on the public AWS bucket)
  roofs      : fitted per building from the LiDAR points: flat, gable or hip,
               with ridge height, eave height and ridge direction

Output is a compact binary mesh (public/models/<slug>.bin) plus a small JSON index
that the app loads and renders with three.js on top of MapLibre.

Usage:
  python model_town.py --town Fairfield --region US-CT --lidar CT_Statewide_B1_2016 --out ../../public/models
Stages are cached in --work, so re-runs are cheap.
"""
from __future__ import annotations

import argparse
import concurrent.futures as cf
import io
import json
import math
import os
import struct
import sys
import time
import urllib.request

import laspy
import numpy as np
import pyarrow.compute as pc
import pyarrow.dataset as ds
import pyarrow.fs as pafs
import pyproj
import shapely
import shapely.affinity
from shapely.geometry.polygon import orient
from shapely.geometry import LineString, MultiLineString, Polygon, mapping, shape

OVERTURE_RELEASE = '2026-11-18.0'
GLUE_GAP_M = 0.75  # footprints closer than this are pieces of one building
LIDAR_BASE = 'https://usgs-lidar-public.s3.amazonaws.com/'
TO_3857 = pyproj.Transformer.from_crs(4326, 3857, always_xy=True)
TO_4326 = pyproj.Transformer.from_crs(3857, 4326, always_xy=True)
SC = 1.0  # cos(latitude): web-mercator metres -> true metres; set in main()


def log(*a):
    print(time.strftime('%H:%M:%S'), *a, flush=True)


def to3857(g):
    return shapely.transform(g, lambda xy: np.column_stack(TO_3857.transform(xy[:, 0], xy[:, 1])))


# --------------------------------------------------------------------------------------
# 1. Boundary + footprints from Overture
# --------------------------------------------------------------------------------------

def overture(path: str):
    fs = pafs.S3FileSystem(anonymous=True, region='us-west-2')
    return ds.dataset(f'overturemaps-us-west-2/release/{OVERTURE_RELEASE}/{path}', filesystem=fs, format='parquet')


def bbox_filter(w, s, e, n):
    b = lambda k: pc.field(('bbox', k))  # noqa: E731
    return (b('xmin') < e) & (b('xmax') > w) & (b('ymin') < n) & (b('ymax') > s)


def fetch_boundary(town: str, region: str, cache: str) -> Polygon:
    if os.path.exists(cache):
        return shape(json.load(open(cache))['geometry'])
    log(f'finding boundary of {town}, {region}')
    t = overture('theme=divisions/type=division_area').to_table(
        columns=['names', 'subtype', 'region', 'geometry'],
        filter=(pc.field('region') == region) & pc.field('subtype').isin(['locality', 'localadmin']),
    )
    best = None
    for r in t.to_pylist():
        if (r['names'] or {}).get('primary') == town:
            g = shapely.from_wkb(r['geometry'])
            if best is None or g.area > best.area:
                best = g
    if best is None:
        sys.exit(f'No boundary found for {town} in {region}')
    json.dump({'geometry': mapping(best)}, open(cache, 'w'))
    return best


def fetch_footprints(area: Polygon, cache: str) -> list[dict]:
    if os.path.exists(cache):
        return json.load(open(cache))
    log('downloading building footprints from Overture')
    t = overture('theme=buildings/type=building').to_table(
        columns=['id', 'geometry', 'height', 'num_floors', 'class', 'is_underground', 'roof_shape'],
        filter=bbox_filter(*area.bounds),
    )
    shapely.prepare(area)
    out = []
    for r in t.to_pylist():
        if r.get('is_underground'):
            continue
        g = shapely.from_wkb(r['geometry'])
        if g.geom_type == 'MultiPolygon':
            g = max(g.geoms, key=lambda p: p.area)
        if g.geom_type != 'Polygon' or not area.contains(g.representative_point()):
            continue
        out.append({'id': r['id'], 'wkt': g.wkt, 'height': r.get('height'), 'floors': r.get('num_floors'),
                    'class': r.get('class'), 'roof_shape': r.get('roof_shape')})
    json.dump(out, open(cache, 'w'))
    return out


def fetch_addresses(area: Polygon, cache: str) -> list[dict]:
    """Address points (house number + street) from Overture's addresses theme."""
    if os.path.exists(cache):
        return json.load(open(cache))
    log('downloading address points from Overture')
    t = overture('theme=addresses/type=address').to_table(
        columns=['geometry', 'number', 'street', 'unit', 'postcode'], filter=bbox_filter(*area.bounds))
    out = []
    for r in t.to_pylist():
        if not r.get('number') or not r.get('street'):
            continue
        p = shapely.from_wkb(r['geometry'])
        out.append({'x': p.x, 'y': p.y, 'number': str(r['number']).strip(), 'street': r['street'].strip(),
                    'postcode': r.get('postcode')})
    json.dump(out, open(cache, 'w'))
    return out


STREET_ABBR = {
    'Road': 'Rd', 'Street': 'St', 'Avenue': 'Ave', 'Lane': 'Ln', 'Drive': 'Dr', 'Court': 'Ct', 'Place': 'Pl',
    'Terrace': 'Ter', 'Boulevard': 'Blvd', 'Circle': 'Cir', 'Highway': 'Hwy', 'Turnpike': 'Tpke', 'Parkway': 'Pkwy',
    'Extension': 'Ext', 'Square': 'Sq', 'Trail': 'Trl', 'Way': 'Way', 'Hill': 'Hl', 'Point': 'Pt', 'North': 'N',
    'South': 'S', 'East': 'E', 'West': 'W',
}


def short_street(name: str) -> str:
    words = name.split()
    compass = ('North', 'South', 'East', 'West')
    # abbreviate the street type (last word, or the one before a trailing compass word) and compass words
    last = len(words) - 2 if len(words) > 2 and words[-1] in compass else len(words) - 1
    return ' '.join(STREET_ABBR.get(w, w) if (i in (last, len(words) - 1) or w in compass) else w
                    for i, w in enumerate(words))


def assign_addresses(polys3857: list, addrs: list[dict]) -> tuple[list, list]:
    """Give each building the address points that sit on it (or just in front of it).

    Points inside a footprint win. Points on a tiny outbuilding go to a real building next to it, and points
    that miss every footprint (parcel centroids, driveway points) go to the nearest building within 25 m.
    Returns (label per building or '', postcode per building or '').
    """
    tree = shapely.STRtree(polys3857)
    area = np.array([p.area * SC * SC for p in polys3857])
    got: list[list] = [[] for _ in polys3857]
    xs, ys = TO_3857.transform(np.array([a['x'] for a in addrs]), np.array([a['y'] for a in addrs]))
    pts = list(shapely.points(xs, ys))
    inside_a, inside_b = tree.query(pts, predicate='within')
    owner = {}
    for ai, bi in zip(inside_a, inside_b):
        if ai not in owner or area[bi] > area[owner[ai]]:
            owner[ai] = bi
    for ai, pt in enumerate(pts):
        bi = owner.get(ai)
        if bi is None or area[bi] < 45:
            near = tree.query(pt, predicate='dwithin', distance=(20 if bi is not None else 25) / SC)
            near = [j for j in near if area[j] >= 45] or ([bi] if bi is not None else list(near))
            if near:
                bi = min(near, key=lambda j: polys3857[j].distance(pt))
        if bi is not None:
            got[bi].append(addrs[ai])
    labels, postcodes = [], []
    for lst in got:
        if not lst:
            labels.append('')
            postcodes.append('')
            continue
        by_street: dict[str, set] = {}
        for a in lst:
            by_street.setdefault(a['street'], set()).add(a['number'])
        street, nums = max(by_street.items(), key=lambda kv: len(kv[1]))
        key = lambda n: (int(''.join(c for c in n if c.isdigit()) or 0), n)
        nums = sorted(nums, key=key)
        num = nums[0] if len(nums) == 1 else f'{nums[0]}–{nums[-1]}'
        label = f'{num} {short_street(street)}'
        if len(by_street) > 1:
            label += f' +{len(by_street) - 1}'
        labels.append(label)
        postcodes.append(next((a['postcode'] for a in lst if a.get('postcode')), '') or '')
    return labels, postcodes


# --------------------------------------------------------------------------------------
# 2. LiDAR: walk the EPT octree, stream LAZ tiles, keep only what we need
# --------------------------------------------------------------------------------------

def ept_nodes(dataset: str, area3857: Polygon, max_depth: int) -> tuple[dict, list[str]]:
    meta = json.load(urllib.request.urlopen(f'{LIDAR_BASE}{dataset}/ept.json'))
    B = meta['bounds']
    if not shapely.box(B[0], B[1], B[3], B[4]).intersects(area3857):
        return meta, []

    def box(key):
        D, X, Y, _ = map(int, key.split('-'))
        s = (B[3] - B[0]) / 2 ** D
        return shapely.box(B[0] + X * s, B[1] + Y * s, B[0] + (X + 1) * s, B[1] + (Y + 1) * s)

    hier: dict[str, int] = {}
    todo = ['0-0-0-0']
    while todo:
        k = todo.pop()
        h = json.load(urllib.request.urlopen(f'{LIDAR_BASE}{dataset}/ept-hierarchy/{k}.json'))
        hier.update(h)
        for kk, v in h.items():
            if v == -1 and kk != k and int(kk.split('-')[0]) <= max_depth and box(kk).intersects(area3857):
                todo.append(kk)
    keys = [k for k, v in hier.items() if v > 0 and int(k.split('-')[0]) <= max_depth and box(k).intersects(area3857)]
    return meta, keys


def read_lidar(datasets, area3857, footprints3857, max_depth, work):
    """Returns (dtm grid info, per-building point arrays). `datasets`: comma-separated EPT names; tiles are
    streamed from every one that overlaps the area (a statewide survey is often split into blocks)."""
    cache = os.path.join(work, f'lidar-d{max_depth}-single.npz')
    if os.path.exists(cache):
        z = np.load(cache)
        return z
    keys = []
    for dataset in [d.strip() for d in datasets.split(',') if d.strip()]:
        _, ks = ept_nodes(dataset, area3857, max_depth)
        if ks:
            log(f'LiDAR {dataset}: {len(ks)} tiles')
        keys += [f'{dataset}/ept-data/{k}' for k in ks]
    log(f'LiDAR: {len(keys)} tiles to stream (depth <= {max_depth})')

    W, S, E, N = area3857.bounds
    CELL = 4.0  # ground grid cell, web-mercator meters
    nx, ny = int((E - W) / CELL) + 1, int((N - S) / CELL) + 1
    gsum = np.zeros((ny, nx), np.float64)
    gcnt = np.zeros((ny, nx), np.uint32)

    tree = shapely.STRtree(footprints3857)
    parts_b, parts_x, parts_y, parts_z = [], [], [], []

    def fetch(key):
        for attempt in range(4):
            try:
                with urllib.request.urlopen(f'{LIDAR_BASE}{key}.laz', timeout=60) as r:
                    return r.read()
            except Exception:
                time.sleep(1 + attempt * 2)
        return None

    done = 0
    total_bytes = 0
    with cf.ThreadPoolExecutor(16) as ex:
        for data in ex.map(fetch, keys):
            done += 1
            if not data:
                continue
            total_bytes += len(data)
            las = laspy.read(io.BytesIO(data))
            x, y, z = np.asarray(las.x), np.asarray(las.y), np.asarray(las.z)
            cls = np.asarray(las.classification)
            nret = np.asarray(las.number_of_returns)
            keep = (x >= W) & (x < E) & (y >= S) & (y < N) & ~np.isin(cls, [7, 9, 18])
            x, y, z, cls, nret = x[keep], y[keep], z[keep], cls[keep], nret[keep]
            g = cls == 2
            if g.any():
                ix = ((x[g] - W) / CELL).astype(np.int64)
                iy = ((y[g] - S) / CELL).astype(np.int64)
                np.add.at(gsum, (iy, ix), z[g])
                np.add.at(gcnt, (iy, ix), 1)
            # Roof candidates: non-ground *single-return* points. Leaves and branches almost always
            # give multiple returns, so this strips most tree canopy hanging over roofs.
            ng = ~g & (nret == 1)
            if ng.any():
                pts = shapely.points(x[ng], y[ng])
                pi, bi = tree.query(pts, predicate='within')
                if len(pi):
                    parts_b.append(bi.astype(np.int32))
                    parts_x.append(x[ng][pi].astype(np.float64))
                    parts_y.append(y[ng][pi].astype(np.float64))
                    parts_z.append(z[ng][pi].astype(np.float32))
            if done % 100 == 0 or done == len(keys):
                log(f'  {done}/{len(keys)} tiles, {total_bytes / 1e6:.0f} MB')

    b = np.concatenate(parts_b) if parts_b else np.zeros(0, np.int32)
    order = np.argsort(b, kind='stable')
    res = dict(
        W=W, S=S, CELL=CELL,
        gsum=gsum, gcnt=gcnt,
        b=b[order],
        x=np.concatenate(parts_x)[order] if parts_x else np.zeros(0),
        y=np.concatenate(parts_y)[order] if parts_y else np.zeros(0),
        z=np.concatenate(parts_z)[order] if parts_z else np.zeros(0, np.float32),
    )
    np.savez(cache, **res)
    return np.load(cache)


# --------------------------------------------------------------------------------------
# 3. Roof fitting
# --------------------------------------------------------------------------------------

FLAT, GABLE, HIP, GABLE_X = 0, 1, 2, 3  # GABLE_X = ridge across the short axis


def obb(poly: Polygon):
    """Oriented box: center, unit long-axis vector, half-length, half-width."""
    r = shapely.minimum_rotated_rectangle(poly)
    c = np.array(r.exterior.coords[:4])
    e1, e2 = c[1] - c[0], c[2] - c[1]
    l1, l2 = np.linalg.norm(e1), np.linalg.norm(e2)
    axis = e1 / l1 if l1 >= l2 else e2 / l2
    return c.mean(axis=0), axis, max(l1, l2) / 2, min(l1, l2) / 2


def roof_value(kind, u, v, a, k, hl, hw):
    if kind == FLAT:
        return np.full_like(u, a)
    if kind == GABLE:
        return a - k * np.abs(v)
    if kind == GABLE_X:
        return a - k * np.abs(u)
    return a - k * np.maximum(np.abs(v), np.abs(u) - (hl - hw))  # HIP


TAU = 0.8  # metres: residuals beyond this count as clutter (trees, chimneys, dormers)


def fit_roof(u, v, z, hl, hw, flat_pen=1.0):
    """Robustly fit flat / gable / hip roofs. Returns (kind, a, k, loss).

    Every model is scored with the same truncated squared loss over *all* points, so a model can't win
    by discarding the awkward points. flat_pen > 1 encodes the prior that houses are rarely flat-roofed.
    """
    best = None
    for kind in (FLAT, GABLE, GABLE_X, HIP):
        m = np.ones(len(z), bool)
        a, k = float(np.median(z)), 0.0
        r = z - a
        for _ in range(4):
            if m.sum() < 6:
                break
            if kind == FLAT:
                a = float(np.median(z[m])); k = 0.0
            else:
                t = roof_value(kind, u[m], v[m], 0.0, -1.0, hl, hw)  # = +|v| etc.
                A = np.column_stack([np.ones(m.sum()), -t])
                (a, k), *_ = np.linalg.lstsq(A, z[m], rcond=None)
            r = z - roof_value(kind, u, v, a, k, hl, hw)
            m = np.abs(r) < max(0.6, 2.0 * np.std(r[m]))
        if kind != FLAT and not (0.12 <= k <= 1.8):  # ~7°..60° pitch
            continue
        loss = float(np.mean(np.minimum(r ** 2, TAU ** 2)))
        score = loss * (flat_pen if kind == FLAT else 1.0)
        if best is None or score < best[4]:
            best = (kind, float(a), float(k), loss, score)
    return best[:4]


def model_building(poly, pts, ground, prior_h, is_house_sized):
    """Return dict(kind, ridge, eave, center, axis, hl, hw) in local metres (z above ground)."""
    center, axis, hl, hw = obb(poly)
    perp = np.array([-axis[1], axis[0]])
    # web-mercator metres are stretched by 1/cos(lat); convert to true metres for slopes
    sc = SC
    src = 'default'
    if pts is not None and ground is not None and len(pts) >= 8:
        d = pts[:, :2] - center
        u, v = d @ axis * sc, d @ perp * sc
        z = pts[:, 2] - ground
        sel = z > 2.0
        u, v, z = u[sel], v[sel], z[sel]
        if len(z) >= 8:
            kind, a, k, rms = fit_roof(u, v, z, hl * sc, hw * sc, 1.5 if is_house_sized else 1.0)
            top = float(np.percentile(z, 95))
            if kind == FLAT:
                ridge = eave = float(np.percentile(z, 85))
            else:
                ridge = a
                half = hl * sc if kind == GABLE_X else hw * sc
                eave = a - k * half
                if eave < 2.4 or ridge > top + 3:
                    kind, ridge, eave = FLAT, float(np.percentile(z, 85)), float(np.percentile(z, 85))
            src = 'lidar'
            return dict(kind=kind, ridge=min(ridge, 300), eave=max(2.4, min(eave, ridge)), center=center,
                        axis=axis, hl=hl, hw=hw, src=src)
    h = prior_h or (8.5 if is_house_sized else 7.0)
    if is_house_sized:
        return dict(kind=GABLE, ridge=h, eave=max(2.6, h * 0.62), center=center, axis=axis, hl=hl, hw=hw,
                    src='overture' if prior_h else src)
    return dict(kind=FLAT, ridge=h, eave=h, center=center, axis=axis, hl=hl, hw=hw,
                src='overture' if prior_h else src)


# --------------------------------------------------------------------------------------
# 3b. One building, many pieces: glue split footprints, cut L/T shapes into wings
# --------------------------------------------------------------------------------------

def group_footprints(polys: list, gap_m: float) -> list[list[int]]:
    """Footprints closer than gap_m are parts of one building (house + wing + porch mapped separately)."""
    tree = shapely.STRtree(polys)
    a, b = tree.query(polys, predicate='dwithin', distance=gap_m / SC)
    par = list(range(len(polys)))

    def find(x):
        while par[x] != x:
            par[x] = par[par[x]]
            x = par[x]
        return x

    for x, y in zip(a, b):
        if x < y:
            par[find(x)] = find(y)
    groups: dict[int, list[int]] = {}
    for i in range(len(polys)):
        groups.setdefault(find(i), []).append(i)
    return sorted(groups.values(), key=lambda g: g[0])


def glue(parts: list, gap_m: float):
    """Union of a group's footprints with the slivers between them closed. Returns a Polygon or None."""
    r = gap_m / SC / 2 + 0.05
    u = shapely.union_all(parts).buffer(r, join_style='mitre').buffer(-r, join_style='mitre')
    u = shapely.make_valid(u)
    if u.geom_type != 'Polygon':
        polys_ = [g for g in shapely.get_parts(u) if g.geom_type == 'Polygon']
        if not polys_:
            return None
        u = max(polys_, key=lambda g: g.area)
    return shapely.simplify(u, 0.25 / SC)


def rect_score(p) -> float:
    r = p.minimum_rotated_rectangle
    return p.area / r.area if r.area > 0 else 1.0


def decompose(poly, depth: int = 0) -> list:
    """Cut a footprint into nearly-rectangular wings, each of which gets its own roof.

    Tries a cut from every reflex corner along each of its two walls and keeps the one that makes the
    pieces most rectangular. L-shapes need one cut, T/U-shapes two.
    """
    area_m2 = poly.area * SC * SC
    score0 = rect_score(poly)
    if depth >= 4 or area_m2 < 45 or score0 >= 0.9 or poly.interiors:
        return [poly]
    poly = orient(poly, 1.0)
    pts = np.array(poly.exterior.coords)[:-1]
    n = len(pts)
    if n > 60:
        return [poly]
    L = math.sqrt(poly.area) * 4
    best, best_score = None, score0 + 0.04
    for i in range(n):
        p0, p1, p2 = pts[i - 1], pts[i], pts[(i + 1) % n]
        e1, e2 = p1 - p0, p2 - p1
        if e1[0] * e2[1] - e1[1] * e2[0] >= 0:  # convex corner (CCW ring)
            continue
        for d in (e1, -e2):
            d = d / (np.linalg.norm(d) or 1)
            ray = LineString([p1 + d * 1e-3, p1 + d * L])
            hit = ray.intersection(poly.boundary)
            if hit.is_empty:
                continue
            q = min(shapely.get_parts(hit), key=lambda g: shapely.Point(p1).distance(g))
            q = np.array(q.coords[0]) if q.geom_type == 'Point' else np.array(q.coords[0])
            cut = LineString([p1 - d * 1e-3, q + d * 1e-3])
            pieces = [g for g in shapely.get_parts(shapely.polygonize(shapely.get_parts(shapely.union_all([poly.boundary, cut]))))
                      if poly.contains(g.representative_point())]
            if len(pieces) != 2 or min(g.area for g in pieces) * SC * SC < 10:
                continue
            sc_ = sum(rect_score(g) * g.area for g in pieces) / poly.area
            if sc_ > best_score:
                best, best_score = pieces, sc_
    if best is None:
        return [poly]
    return [q for g in best for q in decompose(g, depth + 1)]


# --------------------------------------------------------------------------------------
# 4. Mesh: split the footprint along roof creases, triangulate, set z from the roof model
# --------------------------------------------------------------------------------------

def creases(m) -> list[LineString]:
    c, ax, hl, hw = m['center'], m['axis'], m['hl'], m['hw']
    pp = np.array([-ax[1], ax[0]])
    P = lambda u, v: tuple(c + ax * u + pp * v)  # noqa: E731
    big = 2.0
    if m['kind'] == GABLE:
        return [LineString([P(-hl - big, 0), P(hl + big, 0)])]
    if m['kind'] == GABLE_X:
        return [LineString([P(0, -hw - big), P(0, hw + big)])]
    if m['kind'] == HIP:
        r = max(hl - hw, 0)
        lines = [LineString([P(-r, 0), P(r, 0)])] if r > 0.05 else []
        for su in (-1, 1):
            for sv in (-1, 1):
                lines.append(LineString([P(su * r, 0), P(su * (hl + big), sv * (hw + big))]))
        return lines
    return []


def roof_z(m, xy):
    d = xy - m['center']
    ax = m['axis']
    pp = np.array([-ax[1], ax[0]])
    sc = SC
    u, v = d @ ax * sc, d @ pp * sc
    if m['kind'] == FLAT:
        return np.full(len(xy), m['ridge'])
    k = (m['ridge'] - m['eave']) / ((m['hl'] if m['kind'] == GABLE_X else m['hw']) * sc)
    z = roof_value(m['kind'], u, v, m['ridge'], k, m['hl'] * sc, m['hw'] * sc)
    return np.maximum(z, min(m['eave'], m['ridge']) * 0.5)


def mesh_building(poly: Polygon, m):
    poly = shapely.make_valid(poly.buffer(0))
    if poly.geom_type != 'Polygon':
        poly = max(getattr(poly, 'geoms', [poly]), key=lambda g: g.area)
        if poly.geom_type != 'Polygon':
            return None
    poly = orient(poly, 1.0)  # exterior CCW, holes CW -> walls face outward
    cr = creases(m)
    if cr:
        noded = shapely.union_all([poly.boundary, *[c.intersection(poly) for c in cr]])
        pieces = [p for p in shapely.get_parts(shapely.polygonize(shapely.get_parts(noded)))
                  if poly.contains(p.representative_point())]
    else:
        pieces = [poly]

    verts: dict[tuple[int, int], int] = {}
    vx: list[tuple[float, float]] = []

    def vid(x, y):
        key = (round(x * 10), round(y * 10))
        if key not in verts:
            verts[key] = len(vx)
            vx.append((key[0] / 10, key[1] / 10))
        return verts[key]

    tris = []
    for p in pieces:
        for t in shapely.get_parts(shapely.constrained_delaunay_triangles(p)):
            c = list(t.exterior.coords)[:3]
            ids = [vid(*xy) for xy in c]
            if len(set(ids)) == 3:
                tris.append(ids)

    # Walls: footprint rings, densified with every vertex the roof added on the boundary.
    rings = []
    for ring in [poly.exterior, *poly.interiors]:
        coords = list(ring.coords)[:-1]
        if cr:
            extra = [(x, y) for (x, y) in vx if ring.distance(shapely.Point(x, y)) < 0.06]
            pts = coords + extra
            pos = [ring.project(shapely.Point(p)) for p in pts]
            order = np.argsort(pos)
            seen, coords = set(), []
            for i in order:
                key = (round(pts[i][0] * 10), round(pts[i][1] * 10))
                if key not in seen:
                    seen.add(key)
                    coords.append(pts[i])
        rings.append([vid(x, y) for x, y in coords])

    xy = np.array(vx)
    z = roof_z(m, xy)
    return xy, z, rings, tris


# --------------------------------------------------------------------------------------
# 5. Binary writer
# --------------------------------------------------------------------------------------

def write_bin(path, origin, items):
    """
    Little-endian layout:
      'RMB2' | u32 count | f64 originX | f64 originY   (EPSG:3857 metres)
      per building:
        u8 kind | u8 flags | u16 nVerts | u16 nTris | u16 nRings | u16 ringLen[nRings]
        i32 anchorX_dm | i32 anchorY_dm
        nVerts x (i16 dx_dm, i16 dy_dm, u16 z_dm)
        ring indices u16[sum ringLen] | ring edge flags u8[sum ringLen] | tri indices u16[3 * nTris]
      A building can have several rings: one per wing (plus holes). Edge flag bit 0 = the wall from this ring
      vertex to the next is inside the building (where two wings meet): drawn, but without outlines.
      RMB1 is the same without the edge flags.
    """
    with open(path, 'wb') as f:
        f.write(b'RMB2')
        f.write(struct.pack('<Idd', len(items), *origin))
        for kind, flags, xy, z, rings, tris, rflags in items:
            anchor = np.round(xy.mean(axis=0) * 10).astype(np.int64)
            d = np.round(xy * 10).astype(np.int64) - anchor
            f.write(struct.pack('<BBHHH', kind, flags, len(xy), len(tris), len(rings)))
            f.write(struct.pack(f'<{len(rings)}H', *[len(r) for r in rings]))
            f.write(struct.pack('<ii', *anchor))
            v = np.zeros((len(xy), 3), '<u2')
            v[:, :2] = d.astype('<i2').view('<u2')
            v[:, 2] = np.clip(np.round(z * 10), 0, 65535)
            f.write(v.tobytes())
            f.write(np.array([i for r in rings for i in r], '<u2').tobytes())
            f.write(np.array([x for r in rflags for x in r], 'u1').tobytes())
            f.write(np.array(tris, '<u2').reshape(-1).tobytes())


# --------------------------------------------------------------------------------------

def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--town', required=True)
    ap.add_argument('--region', required=True, help='ISO 3166-2, e.g. US-CT')
    ap.add_argument('--lidar', required=True, help='USGS EPT dataset name(s) on s3://usgs-lidar-public, comma-separated')
    ap.add_argument('--buffer-km', type=float, default=2.0)
    ap.add_argument('--depth', type=int, default=9, help='EPT depth: 8 ≈ 0.7 pts/m², 9 ≈ 3 pts/m²')
    ap.add_argument('--work', default='.town-work')
    ap.add_argument('--out', default='../../public/models')
    a = ap.parse_args()

    slug = f"{a.town}-{a.region}".lower().replace(' ', '-')
    work = os.path.join(a.work, slug)
    os.makedirs(work, exist_ok=True)
    os.makedirs(a.out, exist_ok=True)

    town = fetch_boundary(a.town, a.region, os.path.join(work, 'boundary.json'))
    lat = town.centroid.y
    global SC
    SC = math.cos(math.radians(lat))
    town3857 = to3857(town)
    area3857 = town3857.buffer(a.buffer_km * 1000 / math.cos(math.radians(lat)))
    area = shapely.transform(area3857, lambda xy: np.column_stack(TO_4326.transform(xy[:, 0], xy[:, 1])))

    fps = fetch_footprints(area, os.path.join(work, 'footprints.json'))
    log(f'{len(fps)} buildings in {a.town} + {a.buffer_km} km')
    polys = [to3857(shapely.from_wkt(f['wkt'])) for f in fps]

    # LiDAR from a little past the edge, so buildings straddling the boundary get all their points
    lid = read_lidar(a.lidar, area3857.buffer(150 / SC), polys, a.depth, work)
    gsum, gcnt = lid['gsum'], lid['gcnt']
    W, S, CELL = float(lid['W']), float(lid['S']), float(lid['CELL'])
    with np.errstate(invalid='ignore', divide='ignore'):
        dtm = np.where(gcnt > 0, gsum / np.maximum(gcnt, 1), np.nan)
    b, X, Y, Z = lid['b'], lid['x'], lid['y'], lid['z']
    starts = np.searchsorted(b, np.arange(len(polys) + 1))

    def ground_for(poly):
        x0, y0, x1, y1 = poly.buffer(8).bounds
        i0, i1 = max(0, int((x0 - W) / CELL)), int((x1 - W) / CELL) + 1
        j0, j1 = max(0, int((y0 - S) / CELL)), int((y1 - S) / CELL) + 1
        cells = dtm[j0:j1, i0:i1]
        cells = cells[~np.isnan(cells)]
        return float(np.median(cells)) if len(cells) else None

    origin = tuple(np.round(np.array(town3857.centroid.coords[0])))
    groups = group_footprints(polys, GLUE_GAP_M)
    log(f'{len(groups)} buildings after gluing parts closer than {GLUE_GAP_M} m '
        f'({sum(len(g) for g in groups if len(g) > 1)} footprints were pieces of another)')
    items, srcs, kinds, outlines = [], {}, {}, []
    wings_total, t0 = 0, time.time()
    for gi, g in enumerate(groups):
        whole = polys[g[0]] if len(g) == 1 else glue([polys[i] for i in g], GLUE_GAP_M)
        if whole is None or whole.is_empty:
            continue
        pts = [np.column_stack([X[starts[i]:starts[i + 1]], Y[starts[i]:starts[i + 1]], Z[starts[i]:starts[i + 1]]])
               for i in g if starts[i + 1] > starts[i]]
        pts = np.concatenate(pts) if pts else None
        area_m2 = whole.area * SC * SC
        house = area_m2 < 400 and not any(fps[i].get('class') in ('commercial', 'industrial', 'retail', 'warehouse') for i in g)
        prior = max((fps[i]['height'] for i in g if fps[i].get('height')), default=None)
        ground = ground_for(whole)
        wings = decompose(whole) if area_m2 < 6000 else [whole]

        # Fit every wing to its own LiDAR points; wings with too few points borrow the tallest sibling's height.
        models = []
        for w in wings:
            wp = pts[shapely.contains_xy(w, pts[:, 0], pts[:, 1])] if pts is not None else None
            models.append(model_building(w, wp, ground, prior, house))
        lidar_tops = [m['ridge'] for m in models if m['src'] == 'lidar']
        if lidar_tops and len(models) > 1:
            for k, (w, m) in enumerate(zip(wings, models)):
                if m['src'] != 'lidar':
                    models[k] = model_building(w, None, None, max(lidar_tops), house)
                    models[k]['src'] = 'lidar'

        # Mesh each wing; walls where wings meet are flagged so the renderer skips their outlines.
        local_whole = shapely.affinity.translate(whole, -origin[0], -origin[1])
        outline = local_whole.boundary
        xy_all, z_all, rings_all, rflags_all, tris_all = [], [], [], [], []
        nv = 0
        for w, m in zip(wings, models):
            local = shapely.affinity.translate(w, -origin[0], -origin[1])
            m = dict(m, center=m['center'] - np.array(origin))
            try:
                res = mesh_building(local, m)
            except Exception:
                res = None
            if res is None or not res[3]:
                continue
            xy, z, rings, tris = res
            xy_all.append(xy)
            z_all.append(z)
            for r in rings:
                rr = [i + nv for i in r]
                rings_all.append(rr)
                fl = []
                for j in range(len(r)):
                    mid = (xy[r[j]] + xy[r[(j + 1) % len(r)]]) / 2
                    fl.append(1 if outline.distance(shapely.Point(mid)) > 0.15 / SC else 0)
                rflags_all.append(fl)
            tris_all += [[i + nv for i in t] for t in tris]
            nv += len(xy)
        if not xy_all or nv > 4000:
            continue
        main_kind = models[int(np.argmax([w.area for w in wings]))]['kind']
        src = 'lidar' if any(m['src'] == 'lidar' for m in models) else models[0]['src']
        flags = (1 if house else 0) | (2 if src == 'lidar' else 0)
        items.append((main_kind, flags, np.concatenate(xy_all), np.concatenate(z_all), rings_all, tris_all, rflags_all))
        outlines.append(whole)
        wings_total += len(wings)
        srcs[src] = srcs.get(src, 0) + 1
        kinds[main_kind] = kinds.get(main_kind, 0) + 1
        if (gi + 1) % 5000 == 0:
            log(f'  modelled {gi + 1}/{len(groups)} ({time.time() - t0:.0f}s)')
    log(f'  {len(items)} buildings, {wings_total} wings')

    out_bin = os.path.join(a.out, f'{slug}.bin')
    write_bin(out_bin, origin, items)

    # Street addresses, aligned with the buildings as written (index i in the .bin = entry i here).
    addrs = fetch_addresses(area, os.path.join(work, 'addresses.json'))
    labels, postcodes = assign_addresses(outlines, addrs)
    pcs = sorted({p for p in postcodes if p})
    json.dump({'labels': labels, 'postcodes': pcs, 'pc': [pcs.index(p) if p else -1 for p in postcodes]},
              open(os.path.join(a.out, f'{slug}.addr.json'), 'w'), separators=(',', ':'), ensure_ascii=False)
    log(f'  addresses: {len(addrs)} points, {sum(1 for l in labels if l)} of {len(labels)} buildings addressed')
    index = {
        'slug': slug,
        'name': f'{a.town}, {a.region.split("-")[-1]}',
        'file': f'{slug}.bin',
        'origin3857': origin,
        'town': mapping(shapely.simplify(town, 0.0002)),
        'bounds': list(area.bounds),
        'buildings': len(items),
        'addresses': f'{slug}.addr.json',
        'sources': {'footprints': f'Overture Maps {OVERTURE_RELEASE} (OpenStreetMap et al.)',
                    'heights': f'USGS 3DEP LiDAR {a.lidar}',
                    'addresses': f'Overture Maps {OVERTURE_RELEASE} addresses theme'},
    }
    json.dump(index, open(os.path.join(a.out, f'{slug}.json'), 'w'))
    # The app reads index.json to know which towns have detailed models.
    idx_path = os.path.join(a.out, 'index.json')
    towns = json.load(open(idx_path))['towns'] if os.path.exists(idx_path) else []
    towns = [t for t in towns if t.get('slug') != slug] + [{k: v for k, v in index.items() if k != 'sources'}]
    json.dump({'towns': towns}, open(idx_path, 'w'))
    log(f'wrote {out_bin} ({os.path.getsize(out_bin) / 1e6:.1f} MB), {len(items)} buildings')
    log(f'  height source: {srcs}')
    log(f'  roof kinds (0 flat, 1 gable, 2 hip, 3 cross-gable): {kinds}')


if __name__ == '__main__':
    main()
