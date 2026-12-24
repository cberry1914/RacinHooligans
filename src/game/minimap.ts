import type { LL, MapData, Track } from '../types';
import { clamp, project, projectLngLat, polygonArea, polygonCentroid, seededRandom } from '../map/geo';
import { RACERS } from '../data/tracks';

export interface MinimapRacer {
  x: number; z: number; heading: number; name: string; avatar: string; color: string; isPlayer: boolean;
}

const BASE_COLORS: Record<string, string> = {
  water: '#1d3d4d', park: '#1c3525', wood: '#12261b', recreation: '#1c3525', event: '#213a29', cemetery: '#1e3024',
  parking: '#2b3232', commercial: '#282d2b', industrial: '#272b2a', residential: '#16251d',
};

export class RaceMinimap {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D;
  private dpr: number;
  private size = 248;
  private base: HTMLCanvasElement;
  private baseScale = 1;
  private baseMinX = 0; private baseMaxZ = 0; private baseW = 0; private baseH = 0;
  private pinWorld: { x: number; z: number }[] = [];
  private legWorld: { x: number; z: number }[][] = [];
  private images = new Map<string, HTMLImageElement>();

  constructor(canvas: HTMLCanvasElement, data: MapData, track: Track) {
    this.canvas = canvas;
    this.dpr = Math.min(2, window.devicePixelRatio || 1);
    const rect = canvas.getBoundingClientRect();
    this.size = Math.max(180, Math.round(rect.width || 248));
    canvas.width = Math.round(this.size * this.dpr); canvas.height = Math.round(this.size * this.dpr);
    this.ctx = canvas.getContext('2d')!;

    for (const r of RACERS) {
      const img = new Image(); img.src = r.avatar; this.images.set(r.avatar, img);
    }
    this.pinWorld = track.pins.map((p) => project(p.lat, p.lng));
    this.legWorld = track.legs.map((leg) => leg.points.map((p) => project(p.lat, p.lng)));
    this.base = document.createElement('canvas');
    this.renderBase(data);
  }

  private renderBase(data: MapData) {
    // Bounds around the standard route plus a generous map margin.
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (const leg of this.legWorld) for (const p of leg) { minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x); minZ = Math.min(minZ, p.z); maxZ = Math.max(maxZ, p.z); }
    const cx = (minX + maxX) / 2, cz = (minZ + maxZ) / 2;
    const halfW = Math.max(380, (maxX - minX) / 2) * 1.28 + 110;
    const halfH = Math.max(380, (maxZ - minZ) / 2) * 1.28 + 110;
    this.baseMinX = cx - halfW; this.baseMaxZ = cz + halfH;
    const worldW = halfW * 2, worldH = halfH * 2;
    this.baseScale = Math.min(2048 / worldW, 1536 / worldH, 2.2);
    const bw = Math.max(64, Math.ceil(worldW * this.baseScale)), bh = Math.max(64, Math.ceil(worldH * this.baseScale));
    this.baseW = bw; this.baseH = bh;
    this.base.width = bw; this.base.height = bh;
    const ctx = this.base.getContext('2d')!;
    const tx = (x: number) => (x - this.baseMinX) * this.baseScale;
    const ty = (z: number) => (this.baseMaxZ - z) * this.baseScale;
    const minXW = this.baseMinX, maxXW = this.baseMinX + worldW, minZW = cz - halfH, maxZW = cz + halfH;

    ctx.fillStyle = '#101b16'; ctx.fillRect(0, 0, bw, bh);
    // A subtle warm grid gives the map texture without stealing attention from roads.
    ctx.strokeStyle = 'rgba(160,190,170,0.045)'; ctx.lineWidth = 1;
    const gridStep = 150;
    for (let gx = Math.ceil(minXW / gridStep) * gridStep; gx < maxXW; gx += gridStep) {
      ctx.beginPath(); ctx.moveTo(tx(gx), 0); ctx.lineTo(tx(gx), bh); ctx.stroke();
    }
    for (let gz = Math.ceil(minZW / gridStep) * gridStep; gz < maxZW; gz += gridStep) {
      ctx.beginPath(); ctx.moveTo(0, ty(gz)); ctx.lineTo(bw, ty(gz)); ctx.stroke();
    }

    const visible = (pts: { x: number; z: number }[]) => {
      let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
      for (const p of pts) { if (p.x < x0) x0 = p.x; if (p.x > x1) x1 = p.x; if (p.z < z0) z0 = p.z; if (p.z > z1) z1 = p.z; }
      return !(x1 < minXW || x0 > maxXW || z1 < minZW || z0 > maxZW);
    };

    // Areas.
    for (const area of data.areas) {
      const kind = area[2];
      const color = BASE_COLORS[kind];
      if (!color) continue;
      const pts = area[3].map((p) => projectLngLat(p));
      if (pts.length < 3 || !visible(pts)) continue;
      if (kind === 'residential' && polygonArea(pts) < 14000) continue;
      ctx.beginPath();
      pts.forEach((p, i) => { if (i === 0) ctx.moveTo(tx(p.x), ty(p.z)); else ctx.lineTo(tx(p.x), ty(p.z)); });
      ctx.closePath(); ctx.fillStyle = color; ctx.fill();
    }
    // Real canals and rivers.
    for (const w of data.waterways || []) {
      const pts = w[2].map((p) => projectLngLat(p));
      if (pts.length < 2 || !visible(pts)) continue;
      ctx.strokeStyle = '#1d3d4d';
      ctx.lineWidth = Math.max(2.2, w[1] * this.baseScale * 0.85);
      ctx.lineJoin = 'round'; ctx.lineCap = 'round';
      ctx.beginPath();
      pts.forEach((p, i) => { if (i === 0) ctx.moveTo(tx(p.x), ty(p.z)); else ctx.lineTo(tx(p.x), ty(p.z)); });
      ctx.stroke();
    }
    // Roads: minor first, arterials on top.
    const order = ['service', 'residential', 'unclassified', 'living_street', 'road', 'track', 'tertiary_link', 'secondary_link', 'primary_link', 'tertiary', 'secondary', 'primary', 'trunk', 'motorway_link', 'trunk_link', 'motorway'];
    const sorted = [...data.roads].sort((a, b) => order.indexOf(a[2]) - order.indexOf(b[2]));
    for (const pass of [0, 1]) {
      for (const road of sorted) {
        const cls = road[2];
        const major = ['motorway', 'trunk', 'primary', 'secondary', 'tertiary', 'motorway_link', 'trunk_link', 'primary_link', 'secondary_link', 'tertiary_link'].includes(cls);
        if ((pass === 1) !== major) continue;
        const pts = road[10].map((p) => projectLngLat(p));
        if (!visible(pts)) continue;
        let lw = 1.1, col = 'rgba(182,198,187,0.28)';
        if (major) {
          const rank = ['tertiary_link', 'tertiary', 'secondary_link', 'secondary', 'primary_link', 'primary', 'trunk_link', 'trunk', 'motorway_link', 'motorway'].indexOf(cls);
          lw = 2.1 + rank * 0.22; col = cls.startsWith('motorway') || cls.startsWith('trunk') ? 'rgba(213,187,128,0.72)' : 'rgba(213,221,210,0.62)';
        } else if (cls !== 'service') { lw = 1.55; col = 'rgba(205,214,203,0.44)'; }
        ctx.strokeStyle = col; ctx.lineWidth = lw; ctx.lineJoin = 'round'; ctx.lineCap = 'round';
        ctx.beginPath();
        // Skip drawing points far outside the base to save time.
        let started = false;
        for (const p of pts) {
          const x = tx(p.x), y = ty(p.z);
          if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
        }
        ctx.stroke();
      }
    }
    // Gentle vignette on the base map itself.
    const g = ctx.createRadialGradient(bw / 2, bh / 2, Math.min(bw, bh) * 0.32, bw / 2, bh / 2, Math.max(bw, bh) * 0.72);
    g.addColorStop(0, 'rgba(0,0,0,0)'); g.addColorStop(1, 'rgba(3,8,6,0.45)');
    ctx.fillStyle = g; ctx.fillRect(0, 0, bw, bh);
  }

  draw(racers: MinimapRacer[], nextPin: number, legIndex: number, elapsed: number) {
    const ctx = this.ctx, S = this.size, W = S * this.dpr, H = S * this.dpr;
    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.clearRect(0, 0, S, S);
    const player = racers.find((r) => r.isPlayer)!;
    const pin = this.pinWorld[nextPin] || this.pinWorld[0];
    const dist = Math.hypot(pin.x - player.x, pin.z - player.z);
    const radius = clamp(dist * 0.66 + 115, 170, 1900);
    const cx = player.x * 0.56 + pin.x * 0.44, cz = player.z * 0.56 + pin.z * 0.44;
    const viewLeft = cx - radius, viewTop = cz + radius;
    // World x grows to the west, so this formula and the flipped base crop keep east on the
    // right, matching both the real map and what the driver sees facing north.
    const px = (x: number) => (cx - x) / (2 * radius) * S + S / 2;
    const py = (z: number) => -(z - cz) / (2 * radius) * S + S / 2;
    const ppu = S / (2 * radius); // canvas pixels per metre

    ctx.save();
    // Circular bezel.
    ctx.beginPath(); ctx.arc(S / 2, S / 2, S / 2 - 2, 0, Math.PI * 2); ctx.clip();
    ctx.fillStyle = '#101b16'; ctx.fillRect(0, 0, S, S);
    // Base map crop (intersect the source rectangle with the base texture, then place the visible part).
    const sc = this.baseScale;
    const sx0 = clamp((viewLeft - this.baseMinX) * sc, 0, this.baseW);
    const sy0 = clamp((this.baseMaxZ - viewTop) * sc, 0, this.baseH);
    const sx1 = clamp((viewLeft + 2 * radius - this.baseMinX) * sc, 0, this.baseW);
    const sy1 = clamp((this.baseMaxZ - (viewTop - 2 * radius)) * sc, 0, this.baseH);
    if (sx1 > sx0 && sy1 > sy0) {
      const wx0 = this.baseMinX + sx0 / sc, wz0 = viewTop - sy0 / sc;
      const dx0 = (wx0 - viewLeft) * ppu, dy0 = (viewTop - wz0) * ppu;
      const dw = (sx1 - sx0) / sc * ppu, dh = (sy1 - sy0) / sc * ppu;
      // Draw the crop mirrored left-to-right to match the 3D view.
      ctx.save();
      ctx.translate(S, 0); ctx.scale(-1, 1);
      ctx.drawImage(this.base, sx0, sy0, sx1 - sx0, sy1 - sy0, dx0, dy0, dw, dh);
      ctx.restore();
    }
    // All standard legs faint, then the leg to the next pin in bright green.
    ctx.lineJoin = 'round'; ctx.lineCap = 'round';
    for (let i = 0; i < this.legWorld.length; i++) {
      if (i === legIndex) continue;
      ctx.strokeStyle = 'rgba(226,234,224,0.2)'; ctx.lineWidth = Math.max(2, 2.7 * Math.min(1.4, ppu * 28 + 0.6));
      this.strokePath(ctx, this.legWorld[i], px, py);
    }
    const leg = this.legWorld[legIndex];
    if (leg) {
      ctx.save();
      ctx.shadowColor = 'rgba(60,245,130,0.85)'; ctx.shadowBlur = 10;
      ctx.strokeStyle = '#3df085'; ctx.lineWidth = Math.max(4.2, 5.6 * Math.min(1.5, ppu * 40 + 0.7));
      this.strokePath(ctx, leg, px, py);
      ctx.restore();
      ctx.strokeStyle = 'rgba(225,255,230,0.92)'; ctx.lineWidth = 1.6;
      this.strokePath(ctx, leg, px, py);
    }

    // Checkpoint pins.
    for (let i = 0; i < this.pinWorld.length; i++) {
      const p = this.pinWorld[i], x = px(p.x), y = py(p.z);
      if (Math.hypot(x - S / 2, y - S / 2) > S / 2 - 10) continue;
      const target = i === nextPin;
      const visited = nextPin === 0 ? i !== 0 : i < nextPin;
      const isStart = i === 0;
      if (target) {
        const pulse = 1 + Math.sin(elapsed * 5) * 0.18;
        ctx.beginPath(); ctx.arc(x, y, 11 * pulse, 0, Math.PI * 2);
        ctx.strokeStyle = 'rgba(70,245,138,0.42)'; ctx.lineWidth = 3; ctx.stroke();
      }
      ctx.beginPath(); ctx.arc(x, y, isStart ? 9 : 8, 0, Math.PI * 2);
      ctx.fillStyle = target ? '#4bf38a' : isStart ? '#f1efe3' : visited ? 'rgba(160,177,165,0.7)' : 'rgba(20,33,26,0.92)';
      ctx.fill();
      ctx.lineWidth = target ? 2 : 1.5; ctx.strokeStyle = target ? '#10261a' : 'rgba(236,241,232,0.85)'; ctx.stroke();
      ctx.fillStyle = target ? '#0b2114' : visited && !isStart ? '#22332a' : '#f2f1e6';
      ctx.font = '800 9px Arial, sans-serif'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle';
      ctx.fillText(isStart ? 'S' : String(i + 1), x, y + 0.5);
    }

    // Other racers as profile avatars.
    for (const r of racers) {
      if (r.isPlayer) continue;
      const x = clamp(px(r.x), 14, S - 14), y = clamp(py(r.z), 14, S - 14);
      const R = 12;
      ctx.save();
      ctx.beginPath(); ctx.arc(x, y, R + 2.6, 0, Math.PI * 2); ctx.fillStyle = 'rgba(8,14,11,0.9)'; ctx.fill();
      ctx.beginPath(); ctx.arc(x, y, R, 0, Math.PI * 2); ctx.clip();
      const img = this.images.get(r.avatar);
      if (img && img.complete && img.naturalWidth > 0) {
        ctx.drawImage(img, x - R, y - R, R * 2, R * 2);
      } else {
        ctx.fillStyle = r.color; ctx.fillRect(x - R, y - R, R * 2, R * 2);
        ctx.fillStyle = '#fff'; ctx.font = '800 10px Arial'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText(r.name[0] || '?', x, y + 0.5);
      }
      ctx.restore();
      ctx.beginPath(); ctx.arc(x, y, R, 0, Math.PI * 2); ctx.strokeStyle = r.color; ctx.lineWidth = 3; ctx.stroke();
      ctx.beginPath(); ctx.arc(x, y, R + 1.5, 0, Math.PI * 2); ctx.strokeStyle = 'rgba(245,247,242,0.92)'; ctx.lineWidth = 1.3; ctx.stroke();
    }

    // Player marker: a clear arrow that points in the kart's heading.
    {
      const x = clamp(px(player.x), 14, S - 14), y = clamp(py(player.z), 14, S - 14);
      ctx.save();
      ctx.translate(x, y);
      ctx.beginPath(); ctx.arc(0, 0, 12, 0, Math.PI * 2); ctx.fillStyle = 'rgba(7,13,10,0.62)'; ctx.fill();
      ctx.rotate(-player.heading);
      ctx.shadowColor = 'rgba(0,0,0,0.7)'; ctx.shadowBlur = 5;
      ctx.beginPath(); ctx.moveTo(0, -11); ctx.lineTo(8, 8); ctx.lineTo(0, 4.2); ctx.lineTo(-8, 8); ctx.closePath();
      ctx.fillStyle = '#ffffff'; ctx.fill();
      ctx.shadowBlur = 0; ctx.lineWidth = 2.2; ctx.strokeStyle = player.color; ctx.stroke();
      ctx.restore();
    }
    ctx.restore();

    // Bezel ring and north marker.
    ctx.beginPath(); ctx.arc(S / 2, S / 2, S / 2 - 2, 0, Math.PI * 2);
    ctx.strokeStyle = 'rgba(221,231,217,0.28)'; ctx.lineWidth = 2.5; ctx.stroke();
    ctx.fillStyle = 'rgba(13,23,18,0.88)'; ctx.beginPath(); ctx.arc(S / 2, 13, 10, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = '#e9c56e'; ctx.font = '800 10px Arial'; ctx.textAlign = 'center'; ctx.textBaseline = 'middle'; ctx.fillText('N', S / 2, 13.5);
    void W; void H;
  }

  private strokePath(ctx: CanvasRenderingContext2D, pts: { x: number; z: number }[], px: (x: number) => number, py: (z: number) => number) {
    if (!pts.length) return;
    ctx.beginPath();
    for (let i = 0; i < pts.length; i++) {
      const x = px(pts[i].x), y = py(pts[i].z);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    }
    ctx.stroke();
  }
}

export function colorHex(n: number): string { return '#' + n.toString(16).padStart(6, '0'); }
