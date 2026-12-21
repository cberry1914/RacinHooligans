import type { LL, MapData, Pin, RoadTuple, RouteLeg, Track } from '../types';
import { clamp, dist, formatDistance, project } from './geo';

interface AdjEdge { to: number; w: number; road: number; }

export interface SnapResult {
  pin: Pin;
  rawDistance: number;
  nodeId: number;
  road: string;
  roadIdx: number;
  segIdx: number;
  aNode: number;
  bNode: number;
  aLL: LL;
  bLL: LL;
}

/** Weight factors for choosing the standard route. Lower = more preferred. */
const ROUTE_BIAS: Record<string, number> = {
  motorway: 0.78, trunk: 0.8, primary: 0.84, secondary: 0.88, tertiary: 0.9,
  primary_link: 0.95, secondary_link: 0.95, tertiary_link: 0.95, trunk_link: 0.9, motorway_link: 0.9,
  unclassified: 1.0, residential: 1.0, living_street: 1.05, road: 1.0, service: 1.2, track: 1.1,
};

const LON_M = 98280;  // metres per degree longitude at this latitude
const LAT_M = 111320; // metres per degree latitude
/** Join separate OSM road pieces that end within this many metres of each other. */
const CONNECT_GAP = 25;

class MinHeap {
  private ids: number[] = [];
  private costs: number[] = [];
  get size() { return this.ids.length; }
  push(id: number, cost: number) {
    this.ids.push(id); this.costs.push(cost);
    let i = this.ids.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (this.costs[p] <= this.costs[i]) break;
      [this.ids[p], this.ids[i]] = [this.ids[i], this.ids[p]];
      [this.costs[p], this.costs[i]] = [this.costs[i], this.costs[p]];
      i = p;
    }
  }
  pop(): { id: number; cost: number } | null {
    if (!this.ids.length) return null;
    const id = this.ids[0], cost = this.costs[0];
    const lastId = this.ids.pop()!, lastCost = this.costs.pop()!;
    if (this.ids.length) {
      this.ids[0] = lastId; this.costs[0] = lastCost;
      let i = 0;
      for (;;) {
        const l = i * 2 + 1, r = l + 1;
        let m = i;
        if (l < this.ids.length && this.costs[l] < this.costs[m]) m = l;
        if (r < this.ids.length && this.costs[r] < this.costs[m]) m = r;
        if (m === i) break;
        [this.ids[m], this.ids[i]] = [this.ids[i], this.ids[m]];
        [this.costs[m], this.costs[i]] = [this.costs[i], this.costs[m]];
        i = m;
      }
    }
    return { id, cost };
  }
}

export class RoadGraph {
  data: MapData;
  private nodeLL: LL[] = [];
  private nodeKey = new Map<string, number>();
  private adj: AdjEdge[][] = [];
  private roadClass: string[] = [];
  private roadNodes: number[][] = [];
  private routeCache = new Map<string, RouteLeg | null>();

  constructor(data: MapData) {
    this.data = data;
    for (let ri = 0; ri < data.roads.length; ri++) {
      const road = data.roads[ri];
      this.roadClass[ri] = road[2];
      const nodes: number[] = [];
      let prev = -1;
      for (const pt of road[10]) {
        const id = this.ensureNode(pt[1], pt[0]);
        nodes.push(id);
        if (prev >= 0 && prev !== id) {
          const a = this.nodeLL[prev], b = this.nodeLL[id];
          const d = dist(a, b);
          if (d > 0.05) {
            const bias = ROUTE_BIAS[road[2]] ?? 1;
            const w = (d / bias) * (road[5] === 'dirt' ? 1.22 : 1);
            this.adj[prev].push({ to: id, w, road: ri });
            this.adj[id].push({ to: prev, w, road: ri });
          }
        }
        prev = id;
      }
      this.roadNodes.push(nodes);
    }
    this.connectPieces();
  }

  /**
   * Some OSM roads end a few metres from another road without a shared point.
   * Join each pair of nearby road pieces once so every street inside the zone can be reached.
   */
  private connectPieces() {
    const n = this.nodeLL.length;
    // Extra slots hold link points added below for cut-off streets.
    const parent = new Int32Array(n + 64);
    for (let i = 0; i < parent.length; i++) parent[i] = i;
    const find = (x: number): number => {
      while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; }
      return x;
    };
    for (let i = 0; i < n; i++) {
      for (const e of this.adj[i]) {
        const a = find(i), b = find(e.to);
        if (a !== b) parent[a] = b;
      }
    }
    const cell = CONNECT_GAP;
    const grid = new Map<string, number[]>();
    for (let i = 0; i < n; i++) {
      const p = this.nodeLL[i];
      const k = `${Math.floor((p.lng * LON_M) / cell)},${Math.floor((p.lat * LAT_M) / cell)}`;
      const arr = grid.get(k);
      if (arr) arr.push(i); else grid.set(k, [i]);
    }
    const pairs: { d: number; a: number; b: number }[] = [];
    for (let i = 0; i < n; i++) {
      const p = this.nodeLL[i];
      const gx = Math.floor((p.lng * LON_M) / cell), gy = Math.floor((p.lat * LAT_M) / cell);
      for (let dx = -1; dx <= 1; dx++) {
        for (let dy = -1; dy <= 1; dy++) {
          const arr = grid.get(`${gx + dx},${gy + dy}`);
          if (!arr) continue;
          for (const j of arr) {
            if (j <= i) continue;
            const q = this.nodeLL[j];
            const d = Math.hypot((p.lng - q.lng) * LON_M, (p.lat - q.lat) * LAT_M);
            if (d <= CONNECT_GAP) pairs.push({ d, a: i, b: j });
          }
        }
      }
    }
    pairs.sort((x, y) => x.d - y.d);
    for (const pr of pairs) {
      const ra = find(pr.a), rb = find(pr.b);
      if (ra === rb) continue;
      parent[ra] = rb;
      // Make the hop expensive so the standard route only uses it to reach a cut-off street.
      const w = pr.d * 8 + 400;
      this.adj[pr.a].push({ to: pr.b, w, road: -1 });
      this.adj[pr.b].push({ to: pr.a, w, road: -1 });
    }

    // Any street piece that is still cut off (for example a road that OSM leaves 80 m away
    // from the next street) gets one link to the nearest road point, so pins there still work.
    const ISOLATED_GAP = 150;
    const nodes = this.nodeLL;
    for (let guard = 0; guard < 16; guard++) {
      const mainRoot = find(0);
      const sizes = new Map<number, number>();
      for (let i = 0; i < n; i++) { const r = find(i); sizes.set(r, (sizes.get(r) || 0) + 1); }
      const small: number[] = [];
      for (let i = 0; i < n; i++) {
        const r = find(i);
        if (r !== mainRoot && (sizes.get(r) || 0) <= 300) small.push(i);
      }
      if (!small.length) break;
      let best: { d: number; u: number; ri: number; k: number } | null = null;
      for (const i of small) {
        const p = nodes[i];
        const px = p.lng * LON_M, pz = p.lat * LAT_M;
        const root = find(i);
        for (let ri = 0; ri < this.data.roads.length; ri++) {
          const rnodes = this.roadNodes[ri];
          if (!rnodes.length || find(rnodes[0]) === root) continue;
          const pts = this.data.roads[ri][10];
          for (let k = 0; k < pts.length - 1; k++) {
            const ax = pts[k][0] * LON_M, az = pts[k][1] * LAT_M;
            const bx = pts[k + 1][0] * LON_M, bz = pts[k + 1][1] * LAT_M;
            const dx = bx - ax, dz = bz - az;
            const l2 = dx * dx + dz * dz;
            let t = l2 > 1e-9 ? ((px - ax) * dx + (pz - az) * dz) / l2 : 0;
            t = t < 0 ? 0 : t > 1 ? 1 : t;
            const d = Math.hypot(px - (ax + dx * t), pz - (az + dz * t));
            if (d <= ISOLATED_GAP && (!best || d < best.d)) best = { d, u: i, ri, k };
          }
        }
      }
      if (!best) break;
      const { u, ri, k } = best;
      const pts = this.data.roads[ri][10];
      const ax = pts[k][0] * LON_M, az = pts[k][1] * LAT_M;
      const dx = (pts[k + 1][0] - pts[k][0]) * LON_M, dz = (pts[k + 1][1] - pts[k][1]) * LAT_M;
      const p = nodes[u];
      const px = p.lng * LON_M, pz = p.lat * LAT_M;
      const l2 = dx * dx + dz * dz;
      let t = l2 > 1e-9 ? ((px - ax) * dx + (pz - az) * dz) / l2 : 0;
      t = t < 0 ? 0 : t > 1 ? 1 : t;
      const wLL: LL = { lat: (az + dz * t) / LAT_M, lng: (ax + dx * t) / LON_M };
      const wId = this.nodeLL.length;
      this.nodeLL.push(wLL);
      this.adj.push([]);
      const pNode = this.roadNodes[ri][k], qNode = this.roadNodes[ri][k + 1];
      const bias = ROUTE_BIAS[this.roadClass[ri]] ?? 1;
      const addEdge = (aId: number, bId: number, w: number, road: number) => {
        this.adj[aId].push({ to: bId, w, road });
        this.adj[bId].push({ to: aId, w, road });
      };
      if (pNode !== qNode) {
        addEdge(wId, pNode, dist(wLL, this.nodeLL[pNode]) / bias, ri);
        addEdge(wId, qNode, dist(wLL, this.nodeLL[qNode]) / bias, ri);
      }
      addEdge(wId, u, best.d * 8 + 400, -1);
      parent[find(u)] = find(pNode);
    }
  }

  private ensureNode(lat: number, lng: number): number {
    const key = `${lng.toFixed(6)},${lat.toFixed(6)}`;
    let id = this.nodeKey.get(key);
    if (id == null) {
      id = this.nodeLL.length;
      this.nodeKey.set(key, id);
      this.nodeLL.push({ lat, lng });
      this.adj.push([]);
    }
    return id;
  }

  get nodeCount(): number { return this.nodeLL.length; }

  /** Snap a dropped pin to the nearest point on a mapped road. */
  snap(lat: number, lng: number, maxMeters = 120): SnapResult | null {
    const roads = this.data.roads;
    let bestD2 = Infinity;
    let best: SnapResult | null = null;
    for (let ri = 0; ri < roads.length; ri++) {
      const road = roads[ri];
      const pts = road[10];
      const nodes = this.roadNodes[ri];
      for (let k = 0; k < pts.length - 1; k++) {
        const a = pts[k], b = pts[k + 1];
        const ax = (a[0] - lng) * LON_M, az = (a[1] - lat) * LAT_M;
        const dx = (b[0] - a[0]) * LON_M, dz = (b[1] - a[1]) * LAT_M;
        const l2 = dx * dx + dz * dz;
        let t = l2 > 1e-9 ? -(ax * dx + az * dz) / l2 : 0;
        t = t < 0 ? 0 : t > 1 ? 1 : t;
        const px = ax + dx * t, pz = az + dz * t;
        const d2 = px * px + pz * pz;
        if (d2 < bestD2) {
          bestD2 = d2;
          const name = road[1] || this.roadLabel(ri);
          best = {
            pin: { lat: lat + pz / LAT_M, lng: lng + px / LON_M, road: name },
            rawDistance: Math.sqrt(d2),
            nodeId: nodes[k],
            road: name,
            roadIdx: ri, segIdx: k,
            aNode: nodes[k], bNode: nodes[k + 1],
            aLL: { lat: a[1], lng: a[0] }, bLL: { lat: b[1], lng: b[0] },
          };
        }
      }
    }
    if (!best || best.rawDistance > maxMeters) return null;
    return best;
  }

  private roadLabel(ri: number): string {
    const r = this.data.roads[ri];
    const cls = r[2].replace(/_/g, ' ');
    return r[1] || (r[6] ? cls.replace(/\b\w/g, (c) => c.toUpperCase()) : 'Service road');
  }

  /** Standard route (not a shortcut): fastest road path with class bias. */
  routeLeg(from: LL, to: LL): RouteLeg | null {
    const a = this.snap(from.lat, from.lng, 140);
    const b = this.snap(to.lat, to.lng, 140);
    if (!a || !b) return null;
    return this.routeBetween(a, b);
  }

  private routeBetween(a: SnapResult, b: SnapResult): RouteLeg | null {
    const key = `${a.roadIdx}:${a.segIdx}:${a.pin.lat.toFixed(6)},${a.pin.lng.toFixed(6)}>${b.roadIdx}:${b.segIdx}:${b.pin.lat.toFixed(6)},${b.pin.lng.toFixed(6)}`;
    const cached = this.routeCache.get(key);
    if (cached !== undefined) return cached;

    // Both pins on the same piece of road: the route is that piece.
    if (a.roadIdx === b.roadIdx && a.segIdx === b.segIdx) {
      const d = dist(a.pin, b.pin);
      const leg: RouteLeg = d < 0.05 ? { points: [a.pin], distance: 0 } : { points: [a.pin, b.pin], distance: d };
      this.routeCache.set(key, leg);
      return leg;
    }

    const n = this.nodeLL.length;
    const costs = new Float64Array(n).fill(Infinity);
    const prev = new Int32Array(n).fill(-1);
    const prevRoad = new Int32Array(n).fill(-1);
    const done = new Uint8Array(n);
    const heap = new MinHeap();
    const biasA = ROUTE_BIAS[this.roadClass[a.roadIdx]] ?? 1;
    for (const node of [a.aNode, a.bNode]) {
      const c = dist(this.nodeLL[node], a.pin) / biasA;
      if (c < costs[node]) { costs[node] = c; prev[node] = -2; heap.push(node, c); }
    }
    let goalA = false, goalB = false;
    while (heap.size) {
      const cur = heap.pop()!;
      const u = cur.id;
      if (done[u]) continue;
      done[u] = 1;
      if (u === b.aNode || u === b.bNode) {
        if (u === b.aNode) goalA = true;
        if (u === b.bNode) goalB = true;
        if (goalA && goalB) break;
      }
      for (const e of this.adj[u]) {
        if (done[e.to]) continue;
        const nc = cur.cost + e.w;
        if (nc < costs[e.to] - 1e-9) {
          costs[e.to] = nc;
          prev[e.to] = u;
          prevRoad[e.to] = e.road;
          heap.push(e.to, nc);
        }
      }
    }

    const biasB = ROUTE_BIAS[this.roadClass[b.roadIdx]] ?? 1;
    let bestTotal = Infinity, bestNode = -1;
    for (const c of [{ node: b.aNode, ll: b.aLL }, { node: b.bNode, ll: b.bLL }]) {
      if (costs[c.node] === Infinity) continue;
      const total = costs[c.node] + dist(c.ll, b.pin) / biasB;
      if (total < bestTotal) { bestTotal = total; bestNode = c.node; }
    }
    if (bestNode < 0) { this.routeCache.set(key, null); return null; }

    const ids: number[] = [];
    for (let v = bestNode; v !== -1; v = prev[v]) {
      ids.push(v);
      if (prev[v] === -2) break;
    }
    ids.reverse();

    // Rebuild each edge's full OSM geometry so curved roads stay curved on the minimap.
    const points: LL[] = [a.pin];
    // Walk along the pin's road piece to the endpoint where the route leaves.
    if (dist(points[points.length - 1], this.nodeLL[ids[0]]) > 0.05) points.push(this.nodeLL[ids[0]]);
    for (let i = 1; i < ids.length; i++) {
      const u = ids[i - 1], v = ids[i];
      const ri = prevRoad[v];
      if (ri >= 0) {
        const road: RoadTuple = this.data.roads[ri];
        const chain: LL[] = road[10].map((p) => ({ lat: p[1], lng: p[0] }));
        const iu = this.closestIndex(chain, this.nodeLL[u]);
        const iv = this.closestIndex(chain, this.nodeLL[v]);
        if (iu >= 0 && iv >= 0) {
          if (iu < iv) for (let k = iu + 1; k <= iv; k++) points.push(chain[k]);
          else for (let k = iu - 1; k >= iv; k--) points.push(chain[k]);
        } else points.push(this.nodeLL[v]);
      } else points.push(this.nodeLL[v]);
    }
    const last = points[points.length - 1];
    if (dist(last, b.pin) > 0.05) points.push(b.pin);
    else points[points.length - 1] = b.pin;

    let distance = 0;
    for (let i = 1; i < points.length; i++) distance += dist(points[i - 1], points[i]);
    const leg: RouteLeg = { points, distance };
    this.routeCache.set(key, leg);
    return leg;
  }

  private closestIndex(pts: LL[], p: LL): number {
    let best = -1, bd = Infinity;
    for (let i = 0; i < pts.length; i++) {
      const d = Math.abs(pts[i].lat - p.lat) + Math.abs(pts[i].lng - p.lng);
      if (d < bd) { bd = d; best = i; }
    }
    return bd < 1e-5 ? best : -1;
  }

  buildLegs(pins: Pin[]): { legs: RouteLeg[]; length: number } | null {
    if (pins.length < 2) return null;
    const legs: RouteLeg[] = [];
    let length = 0;
    for (let i = 0; i < pins.length; i++) {
      const leg = this.routeLeg(pins[i], pins[(i + 1) % pins.length]);
      if (!leg) return null;
      legs.push(leg);
      length += leg.distance;
    }
    return { legs, length };
  }

  makeTrack(input: {
    id: string; name: string; pins: { lat: number; lng: number }[]; laps: number; badge: string;
    tagline: string; creator?: string; createdAt?: number; builtin?: boolean; custom?: boolean;
  }): Track {
    const pins: Pin[] = input.pins.map((p) => {
      const s = this.snap(p.lat, p.lng, 160);
      return s ? s.pin : { lat: p.lat, lng: p.lng };
    });
    const built = this.buildLegs(pins);
    if (!built) throw new Error(`No road route connects all pins for "${input.name}".`);
    return {
      id: input.id, name: input.name, area: '33610', creator: input.creator || 'GRIDLINE',
      createdAt: input.createdAt || Date.now(), builtin: input.builtin, custom: input.custom,
      pins, legs: built.legs, length: built.length, laps: input.laps,
      tagline: input.tagline, badge: input.badge,
    };
  }

  /** Check that all pins are in the 33610 demo zone rectangle. */
  inZone(lat: number, lng: number): boolean {
    const b = this.data.meta.bbox;
    return lat >= b.south && lat <= b.north && lng >= b.west && lng <= b.east;
  }

  /** Rough travel time estimate for UI. */
  estimatedLapTime(track: Track): number {
    return track.length / 20 + track.pins.length * 0.45;
  }

  describeTrack(track: Track): string {
    return `${formatDistance(track.length)} · ${track.pins.length} pins · ${track.laps} laps`;
  }
}

export function legLengthMeters(points: LL[]): number {
  let d = 0;
  for (let i = 1; i < points.length; i++) d += dist(points[i - 1], points[i]);
  return d;
}

/** Resample a polyline at a fixed spacing, returning world coords on the route. */
export function sampleLegWorld(points: LL[], spacing = 8): { x: number; z: number }[] {
  const out: { x: number; z: number }[] = [];
  let carry = 0;
  for (let i = 1; i < points.length; i++) {
    const a = project(points[i - 1].lat, points[i - 1].lng);
    const b = project(points[i].lat, points[i].lng);
    const seg = Math.hypot(b.x - a.x, b.z - a.z);
    if (seg < 1e-6) continue;
    let t = (spacing - carry) / seg;
    while (t <= 1) {
      out.push({ x: a.x + (b.x - a.x) * t, z: a.z + (b.z - a.z) * t });
      t += spacing / seg;
    }
    carry = (carry + seg) % spacing;
  }
  return out;
}

export { clamp };
