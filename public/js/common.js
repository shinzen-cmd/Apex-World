import * as THREE from '../vendor/three.module.js';
import { RoomEnvironment } from '../vendor/RoomEnvironment.js';
export { THREE };

export const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
export const wrapPi = (a) => { while (a > Math.PI) a -= Math.PI * 2; while (a < -Math.PI) a += Math.PI * 2; return a; };
export const lerp = (a, b, t) => a + (b - a) * t;

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// PBR environment reflections so metallic car paint, carbon fiber & jet fuselages look real
let cachedEnv = null;
export function applyEnvironment(renderer, scene, intensity = 1.0) {
  if (!cachedEnv) {
    const pmrem = new THREE.PMREMGenerator(renderer);
    pmrem.compileEquirectangularShader();
    const envScene = new RoomEnvironment();
    cachedEnv = pmrem.fromScene(envScene, 0.04).texture;
    envScene.dispose();
    pmrem.dispose();
  }
  scene.environment = cachedEnv;
  if ('environmentIntensity' in scene) scene.environmentIntensity = intensity;
}

export function skyDome(stops, radius = 90000, sunDir = null) {
  const c = document.createElement('canvas'); c.width = 512; c.height = 256;
  const g = c.getContext('2d');
  const grad = g.createLinearGradient(0, 0, 0, 256);
  stops.forEach(([p, col]) => grad.addColorStop(p, col));
  g.fillStyle = grad; g.fillRect(0, 0, 512, 256);

  // Subtle glowing sun disc + atmospheric halo on the sky dome
  if (sunDir) {
    const sx = 350, sy = 96;
    const halo = g.createRadialGradient(sx, sy, 2, sx, sy, 90);
    halo.addColorStop(0, 'rgba(255, 252, 238, 0.95)');
    halo.addColorStop(0.14, 'rgba(255, 232, 185, 0.55)');
    halo.addColorStop(0.45, 'rgba(255, 196, 130, 0.16)');
    halo.addColorStop(1, 'rgba(255, 196, 130, 0)');
    g.fillStyle = halo;
    g.fillRect(0, 0, 512, 256);
  }

  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  const m = new THREE.Mesh(
    new THREE.SphereGeometry(radius, 32, 20),
    new THREE.MeshBasicMaterial({ map: tex, side: THREE.BackSide, fog: false, depthWrite: false })
  );
  m.renderOrder = -10; m.frustumCulled = false;
  return m;
}

export function noiseTexture(base, var_, size = 256, repeat = [1, 1], blotch = 0) {
  const c = document.createElement('canvas'); c.width = c.height = size;
  const g = c.getContext('2d'); g.fillStyle = base; g.fillRect(0, 0, size, size);
  for (let i = 0; i < size * size / 4; i++) {
    const v = Math.random() * var_ - var_ / 2;
    g.fillStyle = v > 0 ? `rgba(255,255,255,${v / 255})` : `rgba(0,0,0,${-v / 255})`;
    g.fillRect(Math.random() * size, Math.random() * size, 1 + Math.random() * 2, 1 + Math.random() * 2);
  }
  for (let i = 0; i < blotch; i++) {
    g.fillStyle = Math.random() < 0.5 ? 'rgba(0,0,0,0.08)' : 'rgba(255,255,255,0.05)';
    g.beginPath(); g.arc(Math.random() * size, Math.random() * size, 8 + Math.random() * 26, 0, 7); g.fill();
  }
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(repeat[0], repeat[1]);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}

// Soft circular sprite texture for particles — eliminates hard blinking white squares forever!
function softSpriteTex() {
  const c = document.createElement('canvas'); c.width = c.height = 64;
  const g = c.getContext('2d');
  const gr = g.createRadialGradient(32, 32, 1, 32, 32, 31);
  gr.addColorStop(0, 'rgba(255,255,255,1)');
  gr.addColorStop(0.28, 'rgba(255,255,255,0.72)');
  gr.addColorStop(0.65, 'rgba(255,255,255,0.18)');
  gr.addColorStop(1, 'rgba(255,255,255,0)');
  g.fillStyle = gr;
  g.fillRect(0, 0, 64, 64);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;
  return tex;
}

export class Particles {
  constructor(scene, max = 700) {
    this.max = max; this.i = 0;
    this.pos = new Float32Array(max * 3);
    this.col = new Float32Array(max * 3);
    this.vel = new Float32Array(max * 3);
    this.life = new Float32Array(max);
    this.maxLife = new Float32Array(max);
    this.base = new Float32Array(max * 3);
    this.grav = new Float32Array(max);
    for (let i = 0; i < max; i++) this.pos[i * 3 + 1] = -99999;

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(this.pos, 3));
    geo.setAttribute('color', new THREE.BufferAttribute(this.col, 3));

    this.mat = new THREE.PointsMaterial({
      size: 1.5,
      map: softSpriteTex(),
      vertexColors: true,
      transparent: true,
      opacity: 0.9,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      sizeAttenuation: true
    });
    this.points = new THREE.Points(geo, this.mat);
    this.points.frustumCulled = false;
    scene.add(this.points);
    this.geo = geo;
  }

  clear() {
    for (let i = 0; i < this.max; i++) {
      this.life[i] = 0;
      this.pos[i * 3 + 1] = -99999;
    }
    this.geo.attributes.position.needsUpdate = true;
  }

  spawn(x, y, z, vx, vy, vz, life, r, g, b, grav = 0) {
    const i = this.i; this.i = (this.i + 1) % this.max; const k = i * 3;
    this.pos[k] = x; this.pos[k + 1] = y; this.pos[k + 2] = z;
    this.vel[k] = vx; this.vel[k + 1] = vy; this.vel[k + 2] = vz;
    this.base[k] = r; this.base[k + 1] = g; this.base[k + 2] = b;
    this.life[i] = life; this.maxLife[i] = life; this.grav[i] = grav;
  }

  update(dt) {
    for (let i = 0; i < this.max; i++) {
      const k = i * 3;
      if (this.life[i] <= 0) { this.pos[k + 1] = -99999; continue; }
      this.life[i] -= dt;
      const f = Math.max(0, this.life[i] / this.maxLife[i]);
      const fade = f * f;
      this.vel[k + 1] -= this.grav[i] * dt;
      this.pos[k] += this.vel[k] * dt;
      this.pos[k + 1] += this.vel[k + 1] * dt;
      this.pos[k + 2] += this.vel[k + 2] * dt;
      this.col[k] = this.base[k] * fade;
      this.col[k + 1] = this.base[k + 1] * fade;
      this.col[k + 2] = this.base[k + 2] * fade;
    }
    this.geo.attributes.position.needsUpdate = true;
    this.geo.attributes.color.needsUpdate = true;
  }
}

// Smooth 3D wingtip contrail / ribbon trail (zero squares, silky smooth!)
export class RibbonTrail {
  constructor(scene, maxPts = 48, color = 0xdbeafe, opacity = 0.38) {
    this.max = maxPts;
    this.pts = [];
    this.pos = new Float32Array(maxPts * 3);
    this.geo = new THREE.BufferGeometry();
    this.geo.setAttribute('position', new THREE.BufferAttribute(this.pos, 3));
    this.geo.setDrawRange(0, 0);
    this.mat = new THREE.LineBasicMaterial({ color, transparent: true, opacity, depthWrite: false });
    this.line = new THREE.Line(this.geo, this.mat);
    this.line.frustumCulled = false;
    scene.add(this.line);
    this.scene = scene;
  }
  push(x, y, z) {
    this.pts.push([x, y, z]);
    if (this.pts.length > this.max) this.pts.shift();
    for (let i = 0; i < this.pts.length; i++) {
      this.pos[i * 3] = this.pts[i][0];
      this.pos[i * 3 + 1] = this.pts[i][1];
      this.pos[i * 3 + 2] = this.pts[i][2];
    }
    this.geo.setDrawRange(0, this.pts.length);
    this.geo.attributes.position.needsUpdate = true;
  }
  reset() {
    this.pts.length = 0;
    this.geo.setDrawRange(0, 0);
  }
  dispose() {
    this.scene.remove(this.line);
    this.geo.dispose();
    this.mat.dispose();
  }
}
