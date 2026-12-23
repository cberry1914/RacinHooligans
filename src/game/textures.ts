import * as THREE from 'three';
import { seededRandom } from '../map/geo';

function makeCanvas(w: number, h: number): [HTMLCanvasElement, CanvasRenderingContext2D] {
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  const ctx = c.getContext('2d')!;
  return [c, ctx];
}

function toTexture(canvas: HTMLCanvasElement, repeatX = 1, repeatY = 1, aniso = 4): THREE.CanvasTexture {
  const t = new THREE.CanvasTexture(canvas);
  t.wrapS = THREE.RepeatWrapping;
  t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(repeatX, repeatY);
  t.anisotropy = aniso;
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

function addNoise(ctx: CanvasRenderingContext2D, w: number, h: number, count: number, colors: string[], seed = 1, minR = 0.5, maxR = 2) {
  const r = seededRandom(seed);
  for (let i = 0; i < count; i++) {
    ctx.fillStyle = colors[Math.floor(r() * colors.length)];
    const x = r() * w, y = r() * h, rad = minR + r() * (maxR - minR);
    ctx.beginPath(); ctx.arc(x, y, rad, 0, Math.PI * 2); ctx.fill();
  }
}

function drawPatchLines(ctx: CanvasRenderingContext2D, w: number, h: number, seed: number, dark: string, light: string) {
  const r = seededRandom(seed);
  ctx.lineCap = 'round';
  for (let i = 0; i < 7; i++) {
    ctx.strokeStyle = i % 2 ? dark : light;
    ctx.lineWidth = 1 + r() * 2;
    ctx.beginPath();
    let x = r() * w, y = r() * h;
    ctx.moveTo(x, y);
    for (let k = 0; k < 5; k++) { x += (r() - 0.5) * 60; y += (r() - 0.3) * 36; ctx.lineTo(x, y); }
    ctx.stroke();
  }
}

export function asphaltTexture(seed = 4): THREE.CanvasTexture {
  const [c, x] = makeCanvas(512, 512);
  x.fillStyle = '#34373a'; x.fillRect(0, 0, 512, 512);
  addNoise(x, 512, 512, 5200, ['#2b2e31', '#3c4044', '#45494d', '#292b2d', '#505358', '#25272a'], seed, 0.6, 2.2);
  const r = seededRandom(seed + 11);
  for (let i = 0; i < 14; i++) {
    x.fillStyle = r() > 0.5 ? 'rgba(28,30,32,0.22)' : 'rgba(84,86,87,0.14)';
    x.beginPath(); x.ellipse(r() * 512, r() * 512, 25 + r() * 70, 14 + r() * 35, r() * 3, 0, Math.PI * 2); x.fill();
  }
  drawPatchLines(x, 512, 512, seed + 3, 'rgba(18,19,21,0.55)', 'rgba(92,94,96,0.25)');
  // Tire polish bands.
  const grad = x.createLinearGradient(0, 0, 512, 0);
  grad.addColorStop(0, 'rgba(0,0,0,0)'); grad.addColorStop(0.22, 'rgba(15,16,18,0.25)');
  grad.addColorStop(0.5, 'rgba(0,0,0,0)'); grad.addColorStop(0.78, 'rgba(15,16,18,0.25)'); grad.addColorStop(1, 'rgba(0,0,0,0)');
  x.fillStyle = grad; x.fillRect(0, 0, 512, 512);
  return toTexture(c);
}

export function concreteRoadTexture(): THREE.CanvasTexture {
  const [c, x] = makeCanvas(512, 512);
  x.fillStyle = '#8b8a84'; x.fillRect(0, 0, 512, 512);
  addNoise(x, 512, 512, 4200, ['#7f7e79', '#96958f', '#74736f', '#a19f97', '#85847e'], 8, 0.7, 2.4);
  x.strokeStyle = 'rgba(40,40,38,0.55)'; x.lineWidth = 3;
  for (let i = 0; i <= 512; i += 128) { x.beginPath(); x.moveTo(i, 0); x.lineTo(i, 512); x.stroke(); x.beginPath(); x.moveTo(0, i); x.lineTo(512, i); x.stroke(); }
  drawPatchLines(x, 512, 512, 22, 'rgba(45,45,42,0.45)', 'rgba(180,178,170,0.2)');
  return toTexture(c);
}

export function grassTexture(): THREE.CanvasTexture {
  const [c, x] = makeCanvas(512, 512);
  x.fillStyle = '#56743c'; x.fillRect(0, 0, 512, 512);
  addNoise(x, 512, 512, 6500, ['#4a6832', '#647f45', '#3f5b2c', '#708a4d', '#536f38', '#7b8c52'], 12, 1, 3.4);
  const r = seededRandom(5);
  x.lineWidth = 1;
  for (let i = 0; i < 1700; i++) {
    const gx = r() * 512, gy = r() * 512;
    x.strokeStyle = r() > 0.5 ? 'rgba(120,140,74,0.45)' : 'rgba(42,66,29,0.5)';
    x.beginPath(); x.moveTo(gx, gy); x.lineTo(gx + (r() - 0.5) * 5, gy - 3 - r() * 5); x.stroke();
  }
  const g = x.createLinearGradient(0, 0, 512, 512);
  g.addColorStop(0, 'rgba(140,150,80,0.10)'); g.addColorStop(1, 'rgba(30,50,20,0.12)');
  x.fillStyle = g; x.fillRect(0, 0, 512, 512);
  return toTexture(c);
}

export function dirtTexture(seed = 3): THREE.CanvasTexture {
  const [c, x] = makeCanvas(256, 256);
  x.fillStyle = '#7d6a4d'; x.fillRect(0, 0, 256, 256);
  addNoise(x, 256, 256, 2400, ['#8e7958', '#6d5a40', '#9a8462', '#62523c', '#847050'], seed, 0.8, 3);
  x.strokeStyle = 'rgba(58,45,31,0.4)'; x.lineWidth = 3;
  for (let i = 0; i < 5; i++) { x.beginPath(); x.moveTo(i * 55, 0); x.bezierCurveTo(i * 55 + 20, 80, i * 55 - 15, 160, i * 55 + 10, 256); x.stroke(); }
  return toTexture(c);
}

export function gravelTexture(): THREE.CanvasTexture {
  const [c, x] = makeCanvas(256, 256);
  x.fillStyle = '#8c8678'; x.fillRect(0, 0, 256, 256);
  addNoise(x, 256, 256, 3800, ['#a6a090', '#6f6a5d', '#b8b1a0', '#5f5b51', '#979080'], 17, 1, 3.2);
  return toTexture(c);
}

export function parkingTexture(): THREE.CanvasTexture {
  const [c, x] = makeCanvas(512, 512);
  x.fillStyle = '#3c3e41'; x.fillRect(0, 0, 512, 512);
  addNoise(x, 512, 512, 3200, ['#34363a', '#45484c', '#2c2e31', '#505357'], 33, 0.6, 2.2);
  // Faded parking bays.
  x.strokeStyle = 'rgba(235,232,216,0.72)'; x.lineWidth = 8;
  for (let i = 0; i <= 512; i += 128) {
    x.beginPath(); x.moveTo(i, 20); x.lineTo(i, 160); x.stroke();
    x.beginPath(); x.moveTo(i, 352); x.lineTo(i, 492); x.stroke();
  }
  x.beginPath(); x.moveTo(0, 160); x.lineTo(512, 160); x.stroke();
  x.beginPath(); x.moveTo(0, 352); x.lineTo(512, 352); x.stroke();
  drawPatchLines(x, 512, 512, 91, 'rgba(18,19,20,0.4)', 'rgba(100,100,100,0.15)');
  return toTexture(c);
}

export function sidewalkTexture(): THREE.CanvasTexture {
  const [c, x] = makeCanvas(256, 256);
  x.fillStyle = '#b3afa4'; x.fillRect(0, 0, 256, 256);
  addNoise(x, 256, 256, 2200, ['#a9a59a', '#beb9ad', '#9e9a90', '#c7c2b6'], 29, 0.6, 2);
  x.strokeStyle = 'rgba(70,68,62,0.45)'; x.lineWidth = 3;
  for (let i = 0; i <= 256; i += 128) { x.beginPath(); x.moveTo(i, 0); x.lineTo(i, 256); x.stroke(); x.beginPath(); x.moveTo(0, i); x.lineTo(256, i); x.stroke(); }
  return toTexture(c);
}

export function roofTexture(): THREE.CanvasTexture {
  const [c, x] = makeCanvas(256, 256);
  x.fillStyle = '#77756e'; x.fillRect(0, 0, 256, 256);
  addNoise(x, 256, 256, 2600, ['#67655f', '#85827a', '#5d5b56', '#8f8c83'], 51, 1, 3);
  x.strokeStyle = 'rgba(45,44,40,0.35)'; x.lineWidth = 2;
  for (let i = 0; i <= 256; i += 64) { x.beginPath(); x.moveTo(i, 0); x.lineTo(i, 256); x.stroke(); }
  return toTexture(c);
}

export type FacadeStyle = 'brick' | 'concrete' | 'glass' | 'stucco' | 'industrial' | 'garage' | 'house' | 'church';

export function facadeTexture(style: FacadeStyle): THREE.CanvasTexture {
  const W = 256, H = 256;
  const [c, x] = makeCanvas(W, H);
  const palette: Record<FacadeStyle, { wall: string; wall2: string; frame: string; glass: string; glass2: string }> = {
    brick: { wall: '#8b5d49', wall2: '#7a4d3c', frame: '#e6dfd0', glass: '#394a56', glass2: '#6d8797' },
    concrete: { wall: '#b1aca0', wall2: '#9b978d', frame: '#66645e', glass: '#344752', glass2: '#7894a2' },
    glass: { wall: '#36566a', wall2: '#284556', frame: '#c4ced2', glass: '#284c66', glass2: '#93b9ce' },
    stucco: { wall: '#d5c5a6', wall2: '#c5b492', frame: '#f4ecda', glass: '#31414a', glass2: '#708894' },
    industrial: { wall: '#9a9b97', wall2: '#838480', frame: '#555755', glass: '#3f4b50', glass2: '#72838a' },
    garage: { wall: '#8c8b86', wall2: '#787772', frame: '#ecebe4', glass: '#15191c', glass2: '#232b2f' },
    house: { wall: '#d9d0bd', wall2: '#c8bea8', frame: '#f7f2e6', glass: '#33454f', glass2: '#7f9aa6' },
    church: { wall: '#d0c6b2', wall2: '#bfb49f', frame: '#eae3d2', glass: '#2c3f52', glass2: '#6f8ba0' },
  };
  const p = palette[style];
  // Base wall, two floors per tile so that the texture repeats cleanly.
  x.fillStyle = p.wall; x.fillRect(0, 0, W, H);
  const r = seededRandom(style.length * 37 + 9);
  if (style === 'brick') {
    for (let row = 0; row < 32; row++) {
      for (let col = 0; col < 16; col++) {
        x.fillStyle = r() > 0.5 ? p.wall : p.wall2;
        x.globalAlpha = 0.55;
        x.fillRect(col * 16 - (row % 2) * 8, row * 8, 15, 7);
      }
    }
    x.globalAlpha = 1;
  } else if (style === 'stucco' || style === 'concrete') {
    for (let i = 0; i < 200; i++) {
      x.fillStyle = r() > 0.5 ? 'rgba(255,255,255,0.08)' : 'rgba(0,0,0,0.07)';
      x.beginPath(); x.ellipse(r() * W, r() * H, 8 + r() * 28, 4 + r() * 14, r() * 3, 0, 6.3); x.fill();
    }
    x.fillStyle = 'rgba(0,0,0,0.18)'; x.fillRect(0, 124, W, 4); x.fillRect(0, 252, W, 4);
  } else if (style === 'industrial') {
    for (let i = 0; i < W; i += 8) { x.fillStyle = i % 16 ? 'rgba(255,255,255,0.10)' : 'rgba(0,0,0,0.12)'; x.fillRect(i, 0, 4, H); }
  }
  // Ground floor band and upper band separation.
  x.fillStyle = 'rgba(0,0,0,0.20)'; x.fillRect(0, H - 10, W, 10);
  x.fillStyle = style === 'glass' ? 'rgba(255,255,255,0.12)' : 'rgba(30,28,25,0.22)'; x.fillRect(0, H / 2 - 3, W, 6);

  const drawWindow = (wx: number, wy: number, ww: number, wh: number, ground: boolean) => {
    if (style === 'garage') {
      const deckH = ground ? 78 : 74;
      x.fillStyle = p.glass; x.fillRect(wx, wy, ww, deckH);
      const g = x.createLinearGradient(wx, wy, wx, wy + deckH);
      g.addColorStop(0, 'rgba(0,0,0,0.55)'); g.addColorStop(0.45, 'rgba(0,0,0,0.05)'); g.addColorStop(1, 'rgba(0,0,0,0.45)');
      x.fillStyle = g; x.fillRect(wx, wy, ww, deckH);
      x.fillStyle = p.frame;
      x.fillRect(wx - 10, wy + deckH, ww + 20, 16); // deck slab
      x.fillRect(wx - 8, wy - 12, 16, deckH + 12); // column
      // Parked car silhouettes inside a few openings.
      if (r() > 0.35) {
        x.fillStyle = ['#8e3f36', '#d9d7d0', '#3f5974', '#d0a53a', '#33383c'][Math.floor(r() * 5)];
        x.fillRect(wx + ww * 0.45, wy + deckH - 36, ww * 0.5, 24);
        x.beginPath(); x.ellipse(wx + ww * 0.67, wy + deckH - 38, ww * 0.2, 12, 0, Math.PI, 0); x.fill();
      }
      return;
    }
    // Outer trim.
    x.fillStyle = p.frame; x.fillRect(wx - 5, wy - 5, ww + 10, wh + 10);
    // Glass with sky reflection.
    const g = x.createLinearGradient(wx, wy, wx + ww, wy + wh);
    g.addColorStop(0, p.glass2); g.addColorStop(0.45, p.glass); g.addColorStop(1, p.glass2);
    x.fillStyle = g; x.fillRect(wx, wy, ww, wh);
    // Sky glint.
    x.fillStyle = 'rgba(230,240,245,0.22)';
    x.beginPath(); x.moveTo(wx + ww * 0.1, wy); x.lineTo(wx + ww * 0.42, wy); x.lineTo(wx + ww * 0.12, wy + wh); x.lineTo(wx, wy + wh); x.lineTo(wx, wy + wh * 0.3); x.closePath(); x.fill();
    // Mullions.
    x.fillStyle = p.frame;
    x.fillRect(wx + ww * 0.5 - 2, wy, 4, wh);
    x.fillRect(wx, wy + wh * 0.48 - 2, ww, 4);
    // Sill.
    x.fillStyle = 'rgba(30,25,22,0.28)'; x.fillRect(wx - 7, wy + wh + 5, ww + 14, 5);
    if (ground && style !== 'glass' && style !== 'house' && style !== 'church') {
      // Shop awning.
      x.fillStyle = style === 'brick' ? '#7a2f2b' : style === 'stucco' ? '#3f6e77' : '#595a5a';
      x.fillRect(wx - 9, wy - 17, ww + 18, 12);
      x.fillStyle = 'rgba(255,255,255,0.20)'; x.fillRect(wx - 9, wy - 17, ww + 18, 3);
    }
  };

  if (style === 'house') {
    // Clapboard siding with one window per storey and a front door on the lower floor.
    x.strokeStyle = 'rgba(110,96,74,0.28)'; x.lineWidth = 2;
    for (let yy = 12; yy < H; yy += 16) { x.beginPath(); x.moveTo(0, yy); x.lineTo(W, yy); x.stroke(); }
    x.fillStyle = 'rgba(0,0,0,0.20)'; x.fillRect(0, H - 12, W, 12);
    x.fillStyle = 'rgba(255,255,255,0.20)'; x.fillRect(0, 0, W, 8);
    for (let col = 0; col < 2; col++) {
      drawWindow(col * 128 + 24, 34, 80, 72, false);
      if (col === 1) {
        x.fillStyle = p.frame; x.fillRect(col * 128 + 34, 170, 64, 76);
        x.fillStyle = '#5d4634'; x.fillRect(col * 128 + 38, 174, 56, 72);
        x.fillStyle = '#d9b24c'; x.beginPath(); x.arc(col * 128 + 86, 212, 4, 0, 6.3); x.fill();
      } else {
        drawWindow(col * 128 + 24, 160, 80, 76, true);
      }
    }
  } else if (style === 'church') {
    // Pale stucco with tall arched stained-glass windows.
    for (let i = 0; i < 120; i++) {
      x.fillStyle = r() > 0.5 ? 'rgba(255,255,255,0.07)' : 'rgba(0,0,0,0.07)';
      x.beginPath(); x.ellipse(r() * W, r() * H, 10 + r() * 26, 5 + r() * 12, r() * 3, 0, 6.3); x.fill();
    }
    x.fillStyle = 'rgba(0,0,0,0.18)'; x.fillRect(0, H - 12, W, 12);
    for (let row = 0; row < 2; row++) {
      for (let col = 0; col < 2; col++) {
        const wx = col * 128 + 42, wy = row * 128 + 28, ww = 44, wh = 86;
        x.fillStyle = p.frame;
        x.beginPath(); x.moveTo(wx - 6, wy + wh + 6); x.lineTo(wx - 6, wy + 22);
        x.quadraticCurveTo(wx - 6, wy - 8, wx + ww / 2, wy - 14);
        x.quadraticCurveTo(wx + ww + 6, wy - 8, wx + ww + 6, wy + 22);
        x.lineTo(wx + ww + 6, wy + wh + 6); x.closePath(); x.fill();
        const g = x.createLinearGradient(wx, wy, wx + ww, wy + wh);
        g.addColorStop(0, '#3b5a7a'); g.addColorStop(0.35, '#6b8fb0'); g.addColorStop(0.6, '#8a6a9a'); g.addColorStop(1, '#3f6078');
        x.fillStyle = g;
        x.beginPath(); x.moveTo(wx, wy + wh); x.lineTo(wx, wy + 22);
        x.quadraticCurveTo(wx, wy, wx + ww / 2, wy - 5);
        x.quadraticCurveTo(wx + ww, wy, wx + ww, wy + 22);
        x.lineTo(wx + ww, wy + wh); x.closePath(); x.fill();
        x.strokeStyle = 'rgba(30,30,35,0.55)'; x.lineWidth = 2;
        x.beginPath(); x.moveTo(wx + ww / 2, wy - 3); x.lineTo(wx + ww / 2, wy + wh);
        x.moveTo(wx, wy + wh * 0.5); x.lineTo(wx + ww, wy + wh * 0.5); x.stroke();
      }
    }
  } else if (style === 'glass') {
    // Curtain wall: glass panels with thin mullions.
    x.fillStyle = p.glass; x.fillRect(0, 0, W, H);
    for (let row = 0; row < 4; row++) {
      for (let col = 0; col < 4; col++) {
        const g = x.createLinearGradient(col * 64, row * 64, col * 64 + 64, row * 64 + 64);
        const a = r();
        g.addColorStop(0, a > 0.5 ? p.glass2 : p.glass); g.addColorStop(1, a > 0.5 ? '#3a6079' : '#7ea6bd');
        x.fillStyle = g; x.fillRect(col * 64 + 4, row * 64 + 4, 56, 56);
      }
    }
    x.fillStyle = p.frame;
    for (let i = 0; i <= W; i += 64) { x.fillRect(i - 2, 0, 4, H); x.fillRect(0, i - 2, W, 4); }
    x.fillStyle = 'rgba(0,0,0,0.25)'; x.fillRect(0, H - 12, W, 12);
    x.fillRect(0, 124, W, 8);
  } else if (style === 'garage') {
    for (let row = 0; row < 2; row++) {
      for (let col = 0; col < 2; col++) {
        drawWindow(col * 128 + 12, row * 128 + (row === 0 ? 28 : 150), 104, 70, false);
      }
    }
  } else {
    for (let row = 0; row < 2; row++) {
      for (let col = 0; col < 2; col++) {
        const ground = row === 1;
        const ww = style === 'industrial' ? 92 : 86;
        const wh = ground ? 82 : 68;
        const wx = col * 128 + (128 - ww) / 2;
        const wy = row * 128 + (ground ? 30 : 30);
        drawWindow(wx, wy, ww, wh, ground);
      }
    }
    if (style === 'industrial') {
      x.fillStyle = 'rgba(35,35,33,0.6)'; x.fillRect(0, 0, W, 8); x.fillRect(0, 126, W, 6);
    }
  }
  return toTexture(c);
}

export function waterTexture(): THREE.CanvasTexture {
  const [c, x] = makeCanvas(256, 256);
  const g = x.createLinearGradient(0, 0, 256, 256);
  g.addColorStop(0, '#3f6875'); g.addColorStop(0.5, '#5a8790'); g.addColorStop(1, '#345a68');
  x.fillStyle = g; x.fillRect(0, 0, 256, 256);
  const r = seededRandom(71);
  x.lineWidth = 2;
  for (let i = 0; i < 60; i++) {
    x.strokeStyle = `rgba(220,240,245,${0.08 + r() * 0.2})`;
    const y = r() * 256, xx = r() * 256;
    x.beginPath(); x.moveTo(xx, y); x.quadraticCurveTo(xx + 18, y - 4, xx + 40 + r() * 30, y); x.stroke();
  }
  return toTexture(c);
}

export function cloudTexture(): THREE.CanvasTexture {
  const [c, x] = makeCanvas(256, 128);
  const r = seededRandom(88);
  for (let i = 0; i < 26; i++) {
    const cx = 40 + r() * 176, cy = 50 + r() * 40, rad = 20 + r() * 34;
    const g = x.createRadialGradient(cx, cy, 2, cx, cy, rad);
    g.addColorStop(0, 'rgba(255,255,255,0.55)'); g.addColorStop(0.6, 'rgba(245,248,252,0.25)'); g.addColorStop(1, 'rgba(255,255,255,0)');
    x.fillStyle = g; x.beginPath(); x.ellipse(cx, cy, rad * 1.35, rad * 0.72, 0, 0, 6.3); x.fill();
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

export function blobShadowTexture(): THREE.CanvasTexture {
  const [c, x] = makeCanvas(128, 128);
  const g = x.createRadialGradient(64, 64, 4, 64, 64, 62);
  g.addColorStop(0, 'rgba(0,0,0,0.62)'); g.addColorStop(0.55, 'rgba(0,0,0,0.34)'); g.addColorStop(1, 'rgba(0,0,0,0)');
  x.fillStyle = g; x.fillRect(0, 0, 128, 128);
  const t = new THREE.CanvasTexture(c);
  return t;
}

export function makeTextTexture(text: string, opts: {
  width?: number; height?: number; background?: string; color?: string; font?: string; border?: string;
  sub?: string; checker?: boolean; align?: CanvasTextAlign;
} = {}): THREE.CanvasTexture {
  const W = opts.width || 512, H = opts.height || 128;
  const [c, x] = makeCanvas(W, H);
  if (opts.checker) {
    const s = H / 4;
    for (let yy = 0; yy < 4; yy++) for (let xx = 0; xx < Math.ceil(W / s); xx++) {
      x.fillStyle = (xx + yy) % 2 ? '#101211' : '#f1f0e8';
      x.fillRect(xx * s, yy * s, s, s);
    }
  } else {
    x.fillStyle = opts.background || 'rgba(15,24,19,0.92)';
    x.fillRect(0, 0, W, H);
  }
  if (opts.border) { x.strokeStyle = opts.border; x.lineWidth = Math.max(4, H * 0.05); x.strokeRect(4, 4, W - 8, H - 8); }
  x.textAlign = opts.align || 'center'; x.textBaseline = 'middle';
  const font = opts.font || `800 ${Math.round(H * (opts.sub ? 0.42 : 0.5))}px "Arial Narrow", Arial, sans-serif`;
  x.font = font;
  x.lineJoin = 'round';
  if (opts.checker) {
    // Text sits on a dark ribbon through the checkerboard.
    x.fillStyle = 'rgba(10,14,12,0.86)';
    x.fillRect(8, H * 0.22, W - 16, H * 0.56);
  }
  if (opts.sub) {
    x.fillStyle = opts.color || '#f2f1e6';
    x.font = `700 ${Math.round(H * 0.2)}px Arial, sans-serif`;
    x.fillText(opts.sub, W / 2, H * 0.2);
    x.font = `900 ${Math.round(H * 0.42)}px "Arial Narrow", Arial, sans-serif`;
    x.fillStyle = opts.color || '#f2f1e6';
    x.fillText(text, W / 2, H * 0.6, W - 28);
  } else {
    x.fillStyle = opts.color || '#f2f1e6';
    x.fillText(text, W / 2, H / 2 + 2, W - 24);
  }
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

/** Arrow chevrons for the painted course line. The arrow points along +V (forward). */
export function chevronTexture(): THREE.CanvasTexture {
  const [c, x] = makeCanvas(128, 128);
  x.clearRect(0, 0, 128, 128);
  x.strokeStyle = '#ffffff'; x.lineWidth = 22; x.lineJoin = 'miter'; x.lineCap = 'butt';
  x.beginPath(); x.moveTo(20, 92); x.lineTo(64, 40); x.lineTo(108, 92); x.stroke();
  const t = new THREE.CanvasTexture(c);
  t.wrapS = THREE.ClampToEdgeWrapping; t.wrapT = THREE.RepeatWrapping;
  t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 4;
  return t;
}

export function numberTexture(n: number): THREE.CanvasTexture {
  const [c, x] = makeCanvas(128, 128);
  x.clearRect(0, 0, 128, 128);
  x.fillStyle = 'rgba(12,24,17,0.88)';
  x.beginPath(); x.arc(64, 64, 58, 0, Math.PI * 2); x.fill();
  x.lineWidth = 8; x.strokeStyle = '#51f08a'; x.stroke();
  x.fillStyle = '#f4f8ee'; x.font = '900 70px Arial, sans-serif'; x.textAlign = 'center'; x.textBaseline = 'middle';
  x.fillText(String(n), 64, 68);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace;
  return t;
}
