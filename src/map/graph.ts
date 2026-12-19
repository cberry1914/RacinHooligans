import type { LL, MapData, Pin, RoadTuple, RouteLeg, Track } from '../types';
import { clamp, dist, formatDistance, project } from './geo';

interface AdjEdge { to: number; w: number; road: number; }

interface SnapResult {
  pin: Pin;
  rawDistance: number;
  nodeId: number;
  road: string;
}

/** Weight factors for choosing the standard route. Lower = more preferred. */
const ROUTE_BIAS: Record<string, number> = {
  motorway: 0.78, trunk: 0.8, primary: 0.84, secondary: 0.88, tertiary: 0.9,
  primary_link: 0.95, secondary_link: 0.95, tertiary_link: 0.95, trunk_link: 0.9, motorway_link: 0.9,
  unclassified: 1.0, residential: 1.0, living_street: 1.05, road: 1.0, service: 1.2, track: 1.1,
};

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
  private routeCache = new Map<string, RouteLeg | null>();

  constructor(data: MapData) {
    this.data = data;
    for (let ri = 0; ri < data.roads.length; ri++) {
      const road = data.roads[ri];
      this.roadClass[ri] = road[2];
      let prev = -1;
      for (const pt of road[10]) {
        const id = this.ensureNode(pt[1], pt[0]);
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

  /** Snap a dropped pin to the nearest road vertex. */
  snap(lat: number, lng: number, maxMeters = 120): SnapResult | null {
    let best = -1, bestD = Infinity;
    for (let i = 0; i < this.nodeLL.length; i++) {
      const n = this.nodeLL[i];
      const dx = (n.lng - lng) * 98280; // metres per degree longitude at this latitude
      const dy = (n.lat - lat) * 111320;
      const d2 = dx * dx + dy * dy;
      if (d2 < bestD) { bestD = d2; best = i; }
    }
    if (best < 0) return null;
    const rawDistance = Math.sqrt(bestD);
    if (rawDistance > maxMeters) return null;
    const node = this.nodeLL[best];
    const edge = this.adj[best][0];
    const road = edge ? this.data.roads[edge.road][1] || this.roadLabel(edge.road) : '';
    return {
      pin: { lat: node.lat, lng: node.lng, road },
      rawDistance,
      nodeId: best,
      road,
    };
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
    return this.routeNodes(a.nodeId, b.nodeId);
  }

  private routeNodes(start: number, goal: number): RouteLeg | null {
    if (start === goal) return { points: [this.nodeLL[start]], distance: 0 };
    const cacheKey = `${start}>${goal}`;
    const cached = this.routeCache.get(cacheKey);
    if (cached !== undefined) return cached;
    const n = this.nodeLL.length;
    const costs = new Float64Array(n).fill(Infinity);
    const prev = new Int32Array(n).fill(-1);
    const prevRoad = new Int32Array(n).fill(-1);
    const done = new Uint8Array(n);
    const heap = new MinHeap();
    costs[start] = 0;
    heap.push(start, 0);
    while (heap.size) {
      const cur = heap.pop()!;
      const u = cur.id;
      if (done[u]) continue;
      done[u] = 1;
      if (u === goal) break;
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
    if (prev[goal] === -1) { this.routeCache.set(cacheKey, null); return null; }
    const ids: number[] = [];
    for (let v = goal; v !== -1; v = prev[v]) ids.push(v);
    ids.reverse();
    // Rebuild each edge's full OSM geometry so curved roads stay curved on the minimap.
    const points: LL[] = [this.nodeLL[ids[0]]];
    for (let i = 1; i < ids.length; i++) {
      const u = ids[i - 1], v = ids[i];
      const ri = prevRoad[v];
      if (ri >= 0) {
        const road = this.data.roads[ri];
        const chain: LL[] = road[10].map((p) => ({ lat: p[1], lng: p[0] }));
        const iu = this.closestIndex(chain, this.nodeLL[u]);
        const iv = this.closestIndex(chain, this.nodeLL[v]);
        if (iu >= 0 && iv >= 0) {
          if (iu < iv) for (let k = iu + 1; k <= iv; k++) points.push(chain[k]);
          else for (let k = iu - 1; k >= iv; k--) points.push(chain[k]);
        } else points.push(this.nodeLL[v]);
      } else points.push(this.nodeLL[v]);
    }
    let distance = 0;
    for (let i = 1; i < points.length; i++) distance += dist(points[i - 1], points[i]);
    const leg = { points, distance };
    this.routeCache.set(cacheKey, leg);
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
