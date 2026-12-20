import * as THREE from 'three';
import { blobShadowTexture, makeTextTexture } from './textures';

export interface KartModel {
  group: THREE.Group;
  body: THREE.Group;
  spins: THREE.Group[];
  steers: THREE.Group[];
  flamesL: THREE.Group;
  flamesR: THREE.Group;
  driver: THREE.Group;
  shadow: THREE.Mesh;
  setSteer(angle: number): void;
  setSpin(angle: number): void;
  setLean(roll: number, pitch: number): void;
  setBoost(active: boolean, intensity?: number): void;
}

function limb(a: THREE.Vector3, b: THREE.Vector3, r: number, mat: THREE.Material, radial = 6): THREE.Mesh {
  const dir = new THREE.Vector3().subVectors(b, a);
  const len = dir.length();
  const geo = new THREE.CylinderGeometry(r, r, len, radial);
  const mesh = new THREE.Mesh(geo, mat);
  mesh.position.copy(a).addScaledVector(dir, 0.5);
  mesh.quaternion.setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir.normalize());
  mesh.castShadow = true;
  return mesh;
}

function tube(points: [number, number, number][], r: number, mat: THREE.Material, parent: THREE.Object3D) {
  for (let i = 1; i < points.length; i++) {
    parent.add(limb(new THREE.Vector3(...points[i - 1]), new THREE.Vector3(...points[i]), r, mat));
  }
  for (let i = 1; i < points.length - 1; i++) {
    const j = new THREE.Mesh(new THREE.SphereGeometry(r * 1.02, 8, 6), mat);
    j.position.set(...points[i]); j.castShadow = true; parent.add(j);
  }
}

/** Small kart model: about 1.4 m long, 1.0 m wide, driver head near 0.86 m. 25% smaller than the first real-life scale. */
export const KART_SCALE = 0.585;
/** Rolling radius of the scaled tyres, in metres. */
export const KART_WHEEL_R = 0.31 * KART_SCALE;

export function createKartModel(opts: { color: number; accent: number; number: string; isPlayer?: boolean }): KartModel {
  const group = new THREE.Group();
  const body = new THREE.Group();
  body.scale.setScalar(KART_SCALE);
  group.add(body);

  const paint = new THREE.MeshStandardMaterial({ color: opts.color, roughness: 0.34, metalness: 0.42 });
  const paintDark = new THREE.MeshStandardMaterial({ color: new THREE.Color(opts.color).multiplyScalar(0.55), roughness: 0.42, metalness: 0.45 });
  const accent = new THREE.MeshStandardMaterial({ color: opts.accent, roughness: 0.35, metalness: 0.3 });
  const frameMat = new THREE.MeshStandardMaterial({ color: 0x222628, roughness: 0.5, metalness: 0.72 });
  const chrome = new THREE.MeshStandardMaterial({ color: 0xc6ccce, roughness: 0.22, metalness: 0.92 });
  const rubber = new THREE.MeshStandardMaterial({ color: 0x121314, roughness: 0.94, metalness: 0.02 });
  const engineMat = new THREE.MeshStandardMaterial({ color: 0x3b3f42, roughness: 0.46, metalness: 0.8 });
  const seatMat = new THREE.MeshStandardMaterial({ color: 0x151719, roughness: 0.86, metalness: 0.05 });
  const black = new THREE.MeshStandardMaterial({ color: 0x070808, roughness: 0.72, metalness: 0.08 });
  const lampMat = new THREE.MeshStandardMaterial({ color: 0xfff5d8, emissive: 0xffe8b0, emissiveIntensity: 0.8, roughness: 0.3 });
  const tailMat = new THREE.MeshStandardMaterial({ color: 0xc72020, emissive: 0x8a0a0a, emissiveIntensity: 0.7, roughness: 0.4 });

  const box = (w: number, h: number, d: number, mat: THREE.Material, x: number, y: number, z: number, rx = 0, ry = 0, rz = 0) => {
    const m = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
    m.position.set(x, y, z); m.rotation.set(rx, ry, rz); m.castShadow = true; body.add(m); return m;
  };

  // Chassis and floor pan.
  box(0.98, 0.1, 2.08, frameMat, 0, 0.25, 0.02);
  box(1.12, 0.07, 1.72, paintDark, 0, 0.33, 0.12);
  // Front nose and side pods.
  const nose = box(0.78, 0.22, 0.62, paint, 0, 0.47, 0.82, -0.05);
  nose.geometry = new THREE.BoxGeometry(0.78, 0.22, 0.62);
  box(0.52, 0.1, 0.34, paint, 0, 0.58, 1.05, 0.08);
  box(0.3, 0.16, 1.02, paint, 0.61, 0.4, 0.12);
  box(0.3, 0.16, 1.02, paint, -0.61, 0.4, 0.12);
  box(0.2, 0.05, 0.78, accent, 0.62, 0.5, 0.1);
  box(0.2, 0.05, 0.78, accent, -0.62, 0.5, 0.1);
  // Chrome bumpers and side bars.
  const frontBar = new THREE.Mesh(new THREE.CylinderGeometry(0.05, 0.05, 1.56, 10), chrome);
  frontBar.rotation.z = Math.PI / 2; frontBar.position.set(0, 0.3, 1.26); frontBar.castShadow = true; body.add(frontBar);
  body.add(limb(new THREE.Vector3(-0.35, 0.3, 1.26), new THREE.Vector3(-0.38, 0.3, 0.92), 0.035, chrome));
  body.add(limb(new THREE.Vector3(0.35, 0.3, 1.26), new THREE.Vector3(0.38, 0.3, 0.92), 0.035, chrome));
  const rearBar = new THREE.Mesh(new THREE.CylinderGeometry(0.055, 0.055, 1.62, 10), chrome);
  rearBar.rotation.z = Math.PI / 2; rearBar.position.set(0, 0.36, -1.06); rearBar.castShadow = true; body.add(rearBar);
  body.add(limb(new THREE.Vector3(-0.46, 0.36, -1.06), new THREE.Vector3(-0.46, 0.34, -0.3), 0.035, chrome));
  body.add(limb(new THREE.Vector3(0.46, 0.36, -1.06), new THREE.Vector3(0.46, 0.34, -0.3), 0.035, chrome));
  // Headlights and tail lights.
  for (const sx of [-1, 1]) {
    const hl = new THREE.Mesh(new THREE.SphereGeometry(0.075, 10, 8), lampMat);
    hl.scale.set(1, 0.72, 0.6); hl.position.set(sx * 0.27, 0.51, 1.115); body.add(hl);
    const tl = new THREE.Mesh(new THREE.BoxGeometry(0.2, 0.08, 0.04), tailMat);
    tl.position.set(sx * 0.3, 0.58, -1.04); body.add(tl);
  }

  // Engine block and exhausts behind the seat.
  box(0.56, 0.38, 0.44, engineMat, 0, 0.56, -0.66);
  for (let i = 0; i < 4; i++) box(0.64, 0.035, 0.36, chrome, 0, 0.42 + i * 0.085, -0.66);
  box(0.34, 0.16, 0.22, frameMat, 0, 0.82, -0.62);
  const exhaustEnds: { x: number; y: number; z: number }[] = [];
  for (const sx of [-1, 1]) {
    const ex = limb(new THREE.Vector3(sx * 0.22, 0.6, -0.86), new THREE.Vector3(sx * 0.3, 0.82, -1.14), 0.05, chrome);
    body.add(ex);
    const tip = new THREE.Mesh(new THREE.CylinderGeometry(0.075, 0.065, 0.18, 10), chrome);
    tip.position.set(sx * 0.3, 0.84, -1.16); tip.rotation.x = -0.85; body.add(tip);
    exhaustEnds.push({ x: sx * 0.3, y: 0.86, z: -1.24 });
  }
  // Seat.
  box(0.56, 0.1, 0.55, seatMat, 0, 0.52, -0.22);
  box(0.58, 0.52, 0.14, seatMat, 0, 0.76, -0.46, -0.17);
  box(0.44, 0.24, 0.12, accent, 0, 0.96, -0.54, -0.17);
  // Steering column and wheel.
  body.add(limb(new THREE.Vector3(0, 0.5, 0.62), new THREE.Vector3(0, 0.92, 0.28), 0.028, frameMat));
  const wheel = new THREE.Mesh(new THREE.TorusGeometry(0.19, 0.035, 8, 20), black);
  wheel.position.set(0, 0.94, 0.26); wheel.rotation.x = -1.08; wheel.castShadow = true; body.add(wheel);
  const wheelSpoke = new THREE.Mesh(new THREE.BoxGeometry(0.34, 0.035, 0.035), frameMat);
  wheelSpoke.position.copy(wheel.position); wheelSpoke.rotation.x = -1.08; body.add(wheelSpoke);
  // Nose number roundel.
  const numTex = makeTextTexture(opts.number, { width: 128, height: 128, background: '#f1efe4', color: '#141715', border: '#141715' });
  const numMat = new THREE.MeshBasicMaterial({ map: numTex, transparent: false });
  const roundel = new THREE.Mesh(new THREE.CircleGeometry(0.2, 24), numMat);
  roundel.rotation.x = -Math.PI / 2 + 0.05; roundel.position.set(0, 0.605, 0.86); body.add(roundel);
  // Rear wing on performance karts.
  box(0.86, 0.045, 0.24, paintDark, 0, 1.0, -0.92, 0.12);
  box(0.04, 0.24, 0.12, frameMat, 0.32, 0.88, -0.9);
  box(0.04, 0.24, 0.12, frameMat, -0.32, 0.88, -0.9);

  // Wheels.
  const spins: THREE.Group[] = [];
  const steers: THREE.Group[] = [];
  const wheelDefs = [
    { x: -0.68, z: 0.82, r: 0.27, w: 0.2, front: true },
    { x: 0.68, z: 0.82, r: 0.27, w: 0.2, front: true },
    { x: -0.72, z: -0.72, r: 0.31, w: 0.29, front: false },
    { x: 0.72, z: -0.72, r: 0.31, w: 0.29, front: false },
  ];
  for (const wd of wheelDefs) {
    const steer = new THREE.Group();
    steer.position.set(wd.x, wd.r, wd.z);
    const spin = new THREE.Group();
    steer.add(spin);
    const tireGeo = new THREE.CylinderGeometry(wd.r, wd.r, wd.w, 20);
    tireGeo.rotateZ(Math.PI / 2);
    const tire = new THREE.Mesh(tireGeo, rubber); tire.castShadow = true; spin.add(tire);
    // Rounded shoulders.
    for (const sx of [-1, 1]) {
      const shoulder = new THREE.Mesh(new THREE.TorusGeometry(wd.r * 0.86, wd.w * 0.16, 6, 20), rubber);
      shoulder.rotation.y = Math.PI / 2; shoulder.position.x = sx * wd.w * 0.5; spin.add(shoulder);
    }
    const hubGeo = new THREE.CylinderGeometry(wd.r * 0.52, wd.r * 0.52, wd.w + 0.025, 14);
    hubGeo.rotateZ(Math.PI / 2);
    const hub = new THREE.Mesh(hubGeo, chrome); spin.add(hub);
    const capGeo = new THREE.CylinderGeometry(wd.r * 0.22, wd.r * 0.22, wd.w + 0.045, 10);
    capGeo.rotateZ(Math.PI / 2);
    const cap = new THREE.Mesh(capGeo, accent); spin.add(cap);
    for (let k = 0; k < 5; k++) {
      const spoke = new THREE.Mesh(new THREE.BoxGeometry(wd.w + 0.035, 0.035, wd.r * 0.72), frameMat);
      spoke.rotation.x = (k / 5) * Math.PI; spin.add(spoke);
    }
    body.add(steer);
    spins.push(spin);
    if (wd.front) steers.push(steer);
  }
  // Front fenders / suspension hints.
  box(0.16, 0.05, 0.52, frameMat, 0.48, 0.46, 0.82);
  box(0.16, 0.05, 0.52, frameMat, -0.48, 0.46, 0.82);

  // Driver: a simple black stick figure seated in the kart.
  const driver = new THREE.Group();
  body.add(driver);
  const hipY = 0.64, hipZ = -0.2;
  tube([[0, hipY, hipZ], [0, 0.86, -0.1], [0, 1.06, -0.02]], 0.07, black, driver);
  // Head and neck.
  driver.add(limb(new THREE.Vector3(0, 1.06, -0.02), new THREE.Vector3(0, 1.17, 0.02), 0.042, black));
  const head = new THREE.Mesh(new THREE.SphereGeometry(0.155, 18, 14), black);
  head.position.set(0, 1.31, 0.05); head.scale.set(0.94, 1.06, 0.98); head.castShadow = true; driver.add(head);
  // Arms reaching for the wheel.
  for (const sx of [-1, 1]) {
    tube([
      [sx * 0.17, 1.0, -0.03], [sx * 0.24, 0.86, 0.11], [sx * 0.17, 0.97, 0.235],
    ], 0.038, black, driver);
    const hand = new THREE.Mesh(new THREE.SphereGeometry(0.055, 8, 6), black);
    hand.position.set(sx * 0.17, 0.98, 0.25); hand.castShadow = true; driver.add(hand);
  }
  // Legs bent at the knee, feet on the front frame.
  for (const sx of [-1, 1]) {
    tube([
      [sx * 0.13, hipY, hipZ + 0.03], [sx * 0.25, 0.58, 0.25], [sx * 0.23, 0.36, 0.58],
    ], 0.052, black, driver);
    const foot = new THREE.Mesh(new THREE.BoxGeometry(0.13, 0.08, 0.26), black);
    foot.position.set(sx * 0.23, 0.33, 0.66); foot.rotation.x = -0.12; foot.castShadow = true; driver.add(foot);
  }
  // Simple stick-figure silhouette flexibility: no helmet, no face. Exactly as briefed.

  // Boost flames at the exhaust tips.
  const makeFlame = (sx: number) => {
    const fg = new THREE.Group();
    fg.position.set(sx * 0.3, 0.88, -1.34);
    const outerGeo = new THREE.ConeGeometry(0.15, 1.25, 8, 1, true);
    outerGeo.rotateX(-Math.PI / 2); outerGeo.translate(0, 0, -0.62);
    const outerMat = new THREE.MeshBasicMaterial({ color: 0x4fbcff, transparent: true, opacity: 0.72, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide });
    fg.add(new THREE.Mesh(outerGeo, outerMat));
    const innerGeo = new THREE.ConeGeometry(0.075, 0.72, 8, 1, true);
    innerGeo.rotateX(-Math.PI / 2); innerGeo.translate(0, 0, -0.36);
    const innerMat = new THREE.MeshBasicMaterial({ color: 0xfff2c0, transparent: true, opacity: 0.92, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide });
    fg.add(new THREE.Mesh(innerGeo, innerMat));
    fg.visible = false;
    body.add(fg);
    return fg;
  };
  const flamesR = makeFlame(1), flamesL = makeFlame(-1);

  // Contact shadow.
  const shadow = new THREE.Mesh(
    new THREE.PlaneGeometry(2.2 * KART_SCALE, 3.25 * KART_SCALE),
    new THREE.MeshBasicMaterial({ map: blobShadowTexture(), transparent: true, opacity: 0.75, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -10, polygonOffsetUnits: -10 }),
  );
  shadow.rotation.x = -Math.PI / 2; shadow.position.y = 0.035; shadow.renderOrder = 3;
  group.add(shadow);

  group.traverse((o) => {
    if ((o as THREE.Mesh).isMesh && o !== shadow) { o.castShadow = true; o.receiveShadow = false; }
  });
  shadow.castShadow = false;

  return {
    group, body, spins, steers, flamesL, flamesR, driver, shadow,
    setSteer(angle: number) { for (const s of steers) s.rotation.y = angle; },
    setSpin(angle: number) { for (const s of spins) s.rotation.x = angle; },
    setLean(roll: number, pitch: number) { body.rotation.z = roll; body.rotation.x = pitch; },
    setBoost(active: boolean, intensity = 1) {
      flamesL.visible = active; flamesR.visible = active;
      if (active) {
        const s = 0.75 + Math.random() * 0.5 + intensity * 0.35;
        flamesL.scale.set(1, 1, s); flamesR.scale.set(1, 1, s + Math.random() * 0.2);
      }
    },
  };
}
