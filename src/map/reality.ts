import type { MapData, Pin, RouteLeg } from '../types';
import { dist, pointInPolygon, projectLngLat, type Vec2 } from './geo';

/**
 * Compare a Track Lab route with the real 33610 map.
 * The route is sampled along its length and checked against OpenStreetMap roads,
 * buildings and water, so the editor can show how true to real life it is.
 */

export interface RealityStreet { name: string; meters: number; }

export interface RealityReport {
  /** Share of the route (0..100) that sits on a real mapped street. */
  onRoadPct: number;
  offRoadMeters: number;
  /** Real buildings whose footprint the route passes through. */
  buildingsCrossed: number;
  /** Real water areas the route passes through. */
  waterCrossed: number;
  pinsOnRoad: number;
  pinCount: number;
  /** Route length compared with the straight line between the pins (1 = same). */
  detour: number;
  length: number;
  streets: RealityStreet[];
}

interface Seg { ri: number; ax: number; az: number; bx: number; bz: number; }

interface DataIndex {
  cell: number;
  segs: Seg[];
  segGrid: Map<string, number[]>;
  bldPolys: Vec2[][];
  bldGrid: Map<string, number[]>;
  waterPolys: Vec2[][];
  waterGrid: Map<string, number[]>;
}

const cache = new WeakMap<MapData, DataIndex>();
const SAMPLE_STEP = 5;

function cellKey(gx: number, gy: number): string { return `${gx},${gy}`; }

function addBoxToGrid(grid: Map<string, number[]>, cell: number, x0: number, z0: number, x1: number, z1: number, id: number) {
  const gx0 = Math.floor(x0 / cell), gx1 = Math.floor(x1 / cell);
  const gy0 = Math.floor(z0 / cell), gy1 = Math.floor(z1 / cell);
  for (let gx = gx0; gx <= gx1; gx++) {
    for (let gy = gy0; gy <= gy1; gy++) {
      const k = cellKey(gx, gy);
      const arr = grid.get(k);
      if (arr) arr.push(id); else grid.set(k, [id]);
    }
  }
}

function buildIndex(data: MapData): DataIndex {
  const hit = cache.get(data);
  if (hit) return hit;
  const cell = 80;
  const segs: Seg[] = [];
  const segGrid = new Map<string, number[]>();
  for (let ri = 0; ri < data.roads.length; ri++) {
    const pts = data.roads[ri][10];
    const w = pts.map((p) => projectLngLat(p));
    for (let k = 0; k < w.length - 1; k++) {
      const a = w[k], b = w[k + 1];
      const id = segs.length;
      segs.push({ ri, ax: a.x, az: a.z, bx: b.x, bz: b.z });
      // Expand by 2 m so a point within the "on road" range finds the segment in its own cell.
      addBoxToGrid(segGrid, cell, Math.min(a.x, b.x) - 2, Math.min(a.z, b.z) - 2, Math.max(a.x, b.x) + 2, Math.max(a.z, b.z) + 2, id);
    }
  }
  const bldPolys: Vec2[][] = [];
  const bldGrid = new Map<string, number[]>();
  for (const bl of data.buildings) {
    if (bl[5].length < 3) continue;
    const poly = bl[5].map((p) => projectLngLat(p));
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (const p of poly) { if (p.x < x0) x0 = p.x; if (p.x > x1) x1 = p.x; if (p.z < z0) z0 = p.z; if (p.z > z1) z1 = p.z; }
    const id = bldPolys.length;
    bldPolys.push(poly);
    addBoxToGrid(bldGrid, cell, x0, z0, x1, z1, id);
  }
  const waterPolys: Vec2[][] = [];
  const waterGrid = new Map<string, number[]>();
  for (const a of data.areas) {
    if (a[2] !== 'water' || a[3].length < 3) continue;
    const poly = a[3].map((p) => projectLngLat(p));
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (const p of poly) { if (p.x < x0) x0 = p.x; if (p.x > x1) x1 = p.x; if (p.z < z0) z0 = p.z; if (p.z > z1) z1 = p.z; }
    const id = waterPolys.length;
    waterPolys.push(poly);
    addBoxToGrid(waterGrid, cell, x0, z0, x1, z1, id);
  }
  const idx: DataIndex = { cell, segs, segGrid, bldPolys, bldGrid, waterPolys, waterGrid };
  cache.set(data, idx);
  return idx;
}

function nearestSeg(idx: DataIndex, x: number, z: number): { d2: number; seg: Seg } | null {
  const arr = idx.segGrid.get(cellKey(Math.floor(x / idx.cell), Math.floor(z / idx.cell)));
  if (!arr) return null;
  let best: { d2: number; seg: Seg } | null = null;
  for (const id of arr) {
    const s = idx.segs[id];
    const dx = s.bx - s.ax, dz = s.bz - s.az;
    const l2 = dx * dx + dz * dz;
    let t = l2 > 1e-9 ? ((x - s.ax) * dx + (z - s.az) * dz) / l2 : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const px = s.ax + dx * t, pz = s.az + dz * t;
    const d2 = (x - px) * (x - px) + (z - pz) * (z - pz);
    if (!best || d2 < best.d2) best = { d2, seg: s };
  }
  return best;
}

function hitsPoly(grid: Map<string, number[]>, polys: Vec2[][], cell: number, x: number, z: number, out: Set<number>) {
  const arr = grid.get(cellKey(Math.floor(x / cell), Math.floor(z / cell)));
  if (!arr) return;
  for (const id of arr) {
    if (out.has(id)) continue;
    if (pointInPolygon(x, z, polys[id])) out.add(id);
  }
}

export function analyzeReality(data: MapData, pins: Pin[], legs: RouteLeg[]): RealityReport {
  const idx = buildIndex(data);
  const pinCount = pins.length;
  const pinsOnRoad = pins.filter((p) => !!p.road).length;
  const streetMeters = new Map<string, number>();
  let total = 0, onRoad = 0;
  let curName = '', curMeters = 0;
  const bldHitIds = new Set<number>();
  const waterHitIds = new Set<number>();
  const flushStreet = () => {
    if (curName && curMeters > 0) streetMeters.set(curName, (streetMeters.get(curName) || 0) + curMeters);
    curName = ''; curMeters = 0;
  };
  const addSample = (x: number, z: number, w: number) => {
    if (w <= 0) return;
    total += w;
    const near = nearestSeg(idx, x, z);
    const d = near ? Math.sqrt(near.d2) : Infinity;
    let name = 'Off-road';
    if (near && d <= 1.5) {
      onRoad += w;
      const r = data.roads[near.seg.ri];
      name = r[1] || 'Unnamed street';
    }
    if (name !== curName) { flushStreet(); curName = name; }
    curMeters += w;
    hitsPoly(idx.bldGrid, idx.bldPolys, idx.cell, x, z, bldHitIds);
    hitsPoly(idx.waterGrid, idx.waterPolys, idx.cell, x, z, waterHitIds);
  };

  // Sample every 5 m along the whole route.
  let traveled = 0;
  let nextD = 0;
  for (const leg of legs) {
    if (!leg || leg.points.length < 2) continue;
    for (let i = 1; i < leg.points.length; i++) {
      const a = projectLngLat([leg.points[i - 1].lng, leg.points[i - 1].lat]);
      const b = projectLngLat([leg.points[i].lng, leg.points[i].lat]);
      const segLen = Math.hypot(b.x - a.x, b.z - a.z);
      if (segLen < 1e-6) continue;
      while (nextD <= traveled + segLen + 1e-6) {
        const t = Math.max(0, Math.min(1, (nextD - traveled) / segLen));
        addSample(a.x + (b.x - a.x) * t, a.z + (b.z - a.z) * t, SAMPLE_STEP);
        nextD += SAMPLE_STEP;
      }
      traveled += segLen;
    }
  }
  flushStreet();

  let straight = 0;
  if (pinCount >= 2) {
    for (let i = 0; i < pinCount; i++) straight += dist(pins[i], pins[(i + 1) % pinCount]);
  }
  const streets = [...streetMeters.entries()]
    .map(([name, meters]) => ({ name, meters }))
    .sort((a, b) => b.meters - a.meters);

  return {
    onRoadPct: total > 0 ? (onRoad / total) * 100 : 0,
    offRoadMeters: Math.max(0, total - onRoad),
    buildingsCrossed: bldHitIds.size,
    waterCrossed: waterHitIds.size,
    pinsOnRoad,
    pinCount,
    detour: straight > 1 ? total / straight : 1,
    length: traveled,
    streets,
  };
}
