import { THREE, clamp, mulberry32, skyDome, RibbonTrail } from './common.js';
import { R_EARTH } from './data.js';
import { createAircraftModel, getAircraftSpec } from './models.js';

const TILE_URL = (z, x, y) => `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`;
const ELEV_URL = (z, x, y) => `tile/elev/${z}/${x}/${y}.png`;

// Elevation-displaced terrain on z=11 & z=13 + ultra-sharp airport imagery on z=15
const LAYERS = [
  { z: 9, r: 2, seg: 8, elev: false, yOff: -12, ro: -6 },
  { z: 11, r: 2, seg: 14, elev: true, yOff: -4, ro: -5 },
  { z: 13, r: 2, seg: 14, elev: true, yOff: 0, ro: -4 },
  { z: 15, r: 2, seg: 1, elev: false, yOff: 1.0, ro: -3 }
];

const FLIP = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI);
const V = (x = 0, y = 0, z = 0) => new THREE.Vector3(x, y, z);

class Plane {
  constructor(info, isLocal, isAI, color, mesh, aircraftId, scene) {
    this.id = info.id; this.name = info.name; this.color = color;
    this.isLocal = isLocal; this.isAI = isAI; this.mesh = mesh;
    this.spec = getAircraftSpec(aircraftId);
    this.pos = V(); this.q = new THREE.Quaternion();
    this.speed = 195; this.thr = 0.65; this.hp = 100;
    this.dead = false; this.respawnT = 0; this.gate = 0;
    this.finished = false; this.finishTime = null;
    this.stick = { p: 0, r: 0, y: 0 }; this.g = 1;
    this.net = null; this.prevPos = V(); this.lockT = 0;
    this.aiT = Math.random() * 5; this.vel = V();
    this.trails = isLocal ? [new RibbonTrail(scene, 44, 0xeef6ff, 0.34), new RibbonTrail(scene, 44, 0xeef6ff, 0.34)] : [];
    this.wasSupersonic = false;
  }
  fwd(out = V()) { return out.set(0, 0, 1).applyQuaternion(this.q); }
}

export class AirMode {
  constructor(env) {
    this.env = env; this.planes = []; this.me = null;
    this.camMode = 0; this.frame = 0; this.tiles = new Map();
    this.bullets = []; this.missiles = []; this.enemies = [];
    this.score = 0; this.kills = 0; this.wave = 0;
    this.camQ = new THREE.Quaternion();
    this.baseElevM = null;
    this.elevCanvas = document.createElement('canvas');
    this.elevCanvas.width = this.elevCanvas.height = 32;
    this.elevCtx = this.elevCanvas.getContext('2d', { willReadFrequently: true });
  }

  async start(o) {
    const { scene, camera } = this.env;
    this.scene = scene; this.camera = camera; this.ap = o.airport;
    this.kind = o.kind; this.online = o.online; this.startAt = o.startAt;
    this.group = new THREE.Group(); scene.add(this.group);
    this.rnd = mulberry32(o.seed || 7);

    this.lat0 = this.ap.lat; this.lon0 = this.ap.lon;
    this.cosLat = Math.cos(this.lat0 * Math.PI / 180);
    this.loader = new THREE.TextureLoader();
    this.loader.setCrossOrigin('anonymous');

    scene.background = new THREE.Color(0x9bc4ee);
    scene.fog = new THREE.Fog(0xbcd7f2, 10000, 150000);
    this.sky = skyDome(
      [[0, '#1649a8'], [0.38, '#5f9ee4'], [0.49, '#cde2f8'], [0.505, '#dceaf7'], [1, '#c5daf0']],
      160000,
      true
    );
    this.group.add(this.sky);

    const base = new THREE.Mesh(
      new THREE.PlaneGeometry(900000, 900000),
      new THREE.MeshBasicMaterial({ color: 0x456045 })
    );
    base.rotation.x = -Math.PI / 2; base.position.y = -25; base.renderOrder = -8;
    this.group.add(base); this.base = base;

    this.group.add(new THREE.HemisphereLight(0xdcecff, 0x5c6d50, 1.25));
    const sun = new THREE.DirectionalLight(0xfff4e0, 2.8);
    sun.position.set(2200, 3200, 1100);
    this.group.add(sun);

    this._clouds();
    const hdg = this.ap.hdg * Math.PI / 180;
    this.hdg = hdg;
    this._buildRunway(hdg);

    const mkPlane = async (info, isLocal, isAI, color, aircraftId, slot) => {
      const mesh = await createAircraftModel(aircraftId || 'f15');
      const p = new Plane(info, isLocal, isAI, color, mesh, aircraftId || 'f15', this.group);
      const fwd = V(Math.sin(hdg), 0, -Math.cos(hdg));
      const left = V(-Math.cos(hdg), 0, -Math.sin(hdg));
      p.pos.copy(fwd).multiplyScalar(-450).addScaledVector(left, (slot - 0.5) * 95).setY(480 + slot * 35);
      p.q.setFromRotationMatrix(new THREE.Matrix4().lookAt(V(), fwd.clone().negate(), V(0, 1, 0)));
      p.speed = Math.min(200, p.spec.maxSpeed * 0.55);
      this.group.add(p.mesh);
      this.planes.push(p);
      if (isLocal) this.me = p;
      return p;
    };

    let slot = 0;
    for (const pl of o.players) {
      await mkPlane(pl, pl.id === o.localId, false, new THREE.Color(pl.carColor), pl.aircraft || 'f15', slot++);
    }

    if (this.kind === 'race') {
      this._buildGates(hdg);
      if (!this.online) {
        const names = ['Maverick', 'Viper', 'Iceman'];
        const cols = [0x3b82f6, 0xef4444, 0x22c55e];
        for (let i = 0; i < names.length; i++) {
          const p = await mkPlane({ id: 'ai' + i, name: names[i] }, false, true, new THREE.Color(cols[i]), 'f15', slot++);
          p.skill = 0.88 + i * 0.04;
        }
      }
    } else {
      await this._spawnWave();
    }

    this.particles = this.env.particles;
    this.particles.clear();

    // Tracer bullets (crisp glowing streaks)
    const MAXB = 220;
    this.bGeo = new THREE.BufferGeometry();
    this.bPos = new Float32Array(MAXB * 6);
    this.bGeo.setAttribute('position', new THREE.BufferAttribute(this.bPos, 3));
    this.bLines = new THREE.LineSegments(
      this.bGeo,
      new THREE.LineBasicMaterial({ color: 0xffe484, transparent: true, opacity: 0.95, blending: THREE.AdditiveBlending, depthWrite: false })
    );
    this.bLines.frustumCulled = false;
    this.group.add(this.bLines);
    this.MAXB = MAXB;

    this.camQ.copy(this.me.q);
    this.missilesLeft = 6; this.reloadT = 0; this.gunCool = 0;
    this.lockTarget = null; this.time = 0; this.countLabel = '';
    this.finishedSent = false; this.over = false;

    this._updateTiles(true);
    this._prepRadar();
    camera.near = 1; camera.far = 300000; camera.updateProjectionMatrix();
  }

  // Real-world map + 3D elevation terrain tiles
  toLocal(lat, lon) {
    return {
      x: (lon - this.lon0) * Math.PI / 180 * R_EARTH * this.cosLat,
      z: -(lat - this.lat0) * Math.PI / 180 * R_EARTH
    };
  }
  toGeo(x, z) {
    return {
      lat: this.lat0 - z / R_EARTH * 180 / Math.PI,
      lon: this.lon0 + x / (R_EARTH * this.cosLat) * 180 / Math.PI
    };
  }
  _tileXY(lat, lon, z) {
    const n = 2 ** z;
    const x = Math.floor((lon + 180) / 360 * n);
    const r = lat * Math.PI / 180;
    const y = Math.floor((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n);
    return { x, y };
  }
  _tileLat(y, z) { const n = Math.PI - 2 * Math.PI * y / 2 ** z; return 180 / Math.PI * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n))); }
  _tileLon(x, z) { return x / 2 ** z * 360 - 180; }

  _makeTile(L, tx, ty) {
    const z = L.z, seg = L.seg;
    const l0 = this._tileLon(tx, z), l1 = this._tileLon(tx + 1, z);
    const a0 = this._tileLat(ty, z), a1 = this._tileLat(ty + 1, z);
    const tl = this.toLocal(a0, l0), br = this.toLocal(a1, l1);
    const w = br.x - tl.x, h = br.z - tl.z;
    const cx = (tl.x + br.x) * 0.5, cz = (tl.z + br.z) * 0.5;

    const geo = new THREE.PlaneGeometry(w, h, seg, seg);
    geo.rotateX(-Math.PI / 2);

    const mat = new THREE.MeshStandardMaterial({
      color: 0x5d7a58,
      roughness: 0.96,
      metalness: 0.0,
      depthWrite: L.elev
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.position.set(cx, L.yOff, cz);
    mesh.renderOrder = L.ro;
    mesh.frustumCulled = false;
    mesh.userData.alive = true;

    this.loader.load(TILE_URL(z, tx, ty), (tex) => {
      if (!mesh.userData.alive) { tex.dispose(); return; }
      tex.colorSpace = THREE.SRGBColorSpace;
      tex.anisotropy = 8;
      mat.map = tex;
      mat.color.set(0xffffff);
      mat.needsUpdate = true;
    });

    // Apply real-world 3D Terrarium mountain/valley elevation to z=11 & z=13 tiles!
    if (L.elev) {
      const img = new Image();
      img.crossOrigin = 'anonymous';
      img.onload = () => {
        if (!mesh.userData.alive) return;
        const ctx = this.elevCtx;
        ctx.drawImage(img, 0, 0, 32, 32);
        const data = ctx.getImageData(0, 0, 32, 32).data;
        const pos = geo.attributes.position;
        for (let i = 0; i < pos.count; i++) {
          const vx = pos.getX(i) + cx;
          const vz = pos.getZ(i) + cz;
          const u = clamp((pos.getX(i) / w) + 0.5, 0, 0.999);
          const v = clamp((pos.getZ(i) / h) + 0.5, 0, 0.999);
          const px = Math.floor(u * 31);
          const py = Math.floor(v * 31);
          const k = (py * 32 + px) * 4;
          const elev = (data[k] * 256 + data[k + 1] + data[k + 2] / 256) - 32768;
          if (this.baseElevM === null && Math.hypot(vx, vz) < 4000) this.baseElevM = elev;
          const base = this.baseElevM ?? elev;
          // Flatten smoothly within 2.5km of the airport runway so the runway stays crisp and level
          const dAp = Math.hypot(vx, vz);
          const blend = clamp((dAp - 2200) / 2800, 0, 1);
          const relY = Math.max(-20, (elev - base) * 1.15 * blend);
          pos.setY(i, relY);
        }
        pos.needsUpdate = true;
        geo.computeVertexNormals();
      };
      img.src = ELEV_URL(z, tx, ty);
    }

    this.group.add(mesh);
    return mesh;
  }

  _updateTiles(force) {
    const p = this.me.pos;
    const g = this.toGeo(p.x, p.z);
    for (const L of LAYERS) {
      const c = this._tileXY(g.lat, g.lon, L.z);
      const key = L.z + ':' + c.x + ':' + c.y;
      if (!force && L.cur === key) continue;
      L.cur = key;
      const want = new Set();
      for (let dx = -L.r; dx <= L.r; dx++) {
        for (let dy = -L.r; dy <= L.r; dy++) {
          const k = `${L.z}/${c.x + dx}/${c.y + dy}`;
          want.add(k);
          if (!this.tiles.has(k)) this.tiles.set(k, this._makeTile(L, c.x + dx, c.y + dy));
        }
      }
      for (const [k, m] of this.tiles) {
        if (k.startsWith(L.z + '/') && !want.has(k)) {
          m.userData.alive = false;
          this.group.remove(m);
          m.geometry.dispose();
          if (m.material.map) m.material.map.dispose();
          m.material.dispose();
          this.tiles.delete(k);
        }
      }
    }
  }

  _buildRunway(hdg) {
    const g = new THREE.Group();
    g.rotation.y = -hdg;
    const rwy = new THREE.Mesh(
      new THREE.PlaneGeometry(48, 2800),
      new THREE.MeshBasicMaterial({ color: 0x1e222a, transparent: true, opacity: 0.45, depthWrite: false })
    );
    rwy.rotation.x = -Math.PI / 2; rwy.position.y = 2.0; g.add(rwy);
    const dashGeo = new THREE.PlaneGeometry(2.2, 42);
    const dashMat = new THREE.MeshBasicMaterial({ color: 0xf8fafc, depthWrite: false });
    for (let z = -1250; z <= 1250; z += 95) {
      const m = new THREE.Mesh(dashGeo, dashMat);
      m.rotation.x = -Math.PI / 2; m.position.set(0, 2.3, z); g.add(m);
    }
    const edgeGeo = new THREE.SphereGeometry(2.4, 6, 6);
    const edgeMat = new THREE.MeshBasicMaterial({ color: 0xffe8a3, fog: false });
    const endMat = new THREE.MeshBasicMaterial({ color: 0x22ff88, fog: false });
    for (let z = -1350; z <= 1350; z += 180) {
      for (const s of [-1, 1]) {
        const l = new THREE.Mesh(edgeGeo, Math.abs(z) > 1200 ? endMat : edgeMat);
        l.position.set(s * 28, 3.2, z); g.add(l);
      }
    }
    const twrMat = new THREE.MeshStandardMaterial({ color: 0xd8dee9, roughness: 0.55 });
    const shaft = new THREE.Mesh(new THREE.CylinderGeometry(5, 7, 46, 12), twrMat);
    shaft.position.set(170, 23, -120); g.add(shaft);
    const cab = new THREE.Mesh(new THREE.CylinderGeometry(11, 7, 9, 12), new THREE.MeshStandardMaterial({ color: 0x1d3557, metalness: 0.85, roughness: 0.1 }));
    cab.position.set(170, 49, -120); g.add(cab);
    const beacon = new THREE.Mesh(new THREE.SphereGeometry(3, 8, 8), new THREE.MeshBasicMaterial({ color: 0xff3b30, fog: false }));
    beacon.position.set(170, 58, -120); g.add(beacon);
    this.group.add(g);
  }

  _clouds() {
    const c = document.createElement('canvas'); c.width = c.height = 128; const g = c.getContext('2d');
    for (let i = 0; i < 11; i++) {
      const x = 36 + Math.random() * 56, y = 48 + Math.random() * 34, r = 20 + Math.random() * 24;
      const gr = g.createRadialGradient(x, y, 0, x, y, r);
      gr.addColorStop(0, 'rgba(255,255,255,0.52)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
      g.fillStyle = gr; g.fillRect(0, 0, 128, 128);
    }
    const tex = new THREE.CanvasTexture(c); tex.colorSpace = THREE.SRGBColorSpace;
    this.clouds = [];
    const mat = new THREE.SpriteMaterial({ map: tex, transparent: true, depthWrite: false, fog: true });
    for (let i = 0; i < 65; i++) {
      const s = new THREE.Sprite(mat);
      const sc = 950 + this.rnd() * 1900;
      s.scale.set(sc, sc * 0.52, 1);
      s.position.set((this.rnd() - 0.5) * 32000, 1500 + this.rnd() * 2000, (this.rnd() - 0.5) * 32000);
      this.group.add(s); this.clouds.push(s);
    }
  }

  _buildGates(hdg) {
    this.gates = [];
    let ang = hdg, pos = V(Math.sin(hdg) * 950, 460, -Math.cos(hdg) * 950);
    const N = 12;
    for (let i = 0; i < N; i++) {
      ang += (this.rnd() - 0.5) * 0.95;
      const d = 1800 + this.rnd() * 850;
      const dir = V(Math.sin(ang), 0, -Math.cos(ang));
      pos = pos.clone().addScaledVector(dir, d);
      pos.y = clamp(pos.y + (this.rnd() - 0.5) * 480, 320, 1100);
      this.gates.push({ pos: pos.clone(), dir, r: 95 });
    }
    const ringGeo = new THREE.TorusGeometry(95, 5.5, 12, 44);
    this.gates.forEach((gt) => {
      const m = new THREE.Mesh(ringGeo, new THREE.MeshBasicMaterial({ color: 0xff9a2e, transparent: true, opacity: 0.92, fog: false }));
      m.position.copy(gt.pos); m.lookAt(gt.pos.clone().add(gt.dir)); this.group.add(m); gt.mesh = m;
      const inner = new THREE.Mesh(
        new THREE.CircleGeometry(92, 32),
        new THREE.MeshBasicMaterial({ color: 0x3dff8a, transparent: true, opacity: 0.12, side: THREE.DoubleSide, depthWrite: false, fog: false })
      );
      inner.position.copy(gt.pos); inner.quaternion.copy(m.quaternion); this.group.add(inner); gt.inner = inner;
    });
    this.totalGates = N;
  }

  async _spawnWave() {
    this.wave++; const n = 1 + this.wave; const me = this.me;
    for (let i = 0; i < n; i++) {
      const a = this.rnd() * Math.PI * 2, d = 2400 + this.rnd() * 1400;
      const mesh = await createAircraftModel('f15');
      const p = new Plane({ id: 'bandit' + this.wave + '_' + i, name: 'Bandit' }, false, true, new THREE.Color(0xef4444), mesh, 'f15', this.group);
      p.pos.set(me.pos.x + Math.cos(a) * d, clamp(me.pos.y + (this.rnd() - 0.5) * 550, 500, 1600), me.pos.z + Math.sin(a) * d);
      p.speed = 215; p.hp = 60; p.enemy = true; p.skill = 0.85 + this.rnd() * 0.25;
      p.q.setFromRotationMatrix(new THREE.Matrix4().lookAt(V(), me.pos.clone().sub(p.pos).normalize().negate(), V(0, 1, 0)));
      this.group.add(p.mesh); this.planes.push(p); this.enemies.push(p);
    }
    this.env.ui.banner(`⚠ WAVE ${this.wave} — ${n} BANDITS INBOUND`, 2200);
  }

  _fireBullet(from, dir, owner, speed = 980) {
    if (this.bullets.length >= this.MAXB) this.bullets.shift();
    this.bullets.push({ p: from.clone(), v: dir.clone().multiplyScalar(speed).add(owner.fwd().multiplyScalar(owner.speed * 0.3)), life: 1.5, owner });
  }

  _fireMissile(owner, target) {
    const grp = new THREE.Group();
    const body = new THREE.Mesh(new THREE.CylinderGeometry(0.22, 0.22, 4.2, 8), new THREE.MeshStandardMaterial({ color: 0xe5e7eb, metalness: 0.4 }));
    body.rotation.x = Math.PI / 2; grp.add(body);
    const tip = new THREE.Mesh(new THREE.ConeGeometry(0.22, 0.9, 8), new THREE.MeshBasicMaterial({ color: 0xff4438 }));
    tip.rotation.x = Math.PI / 2; tip.position.z = 2.55; grp.add(tip);
    this.group.add(grp);
    const d = owner.fwd();
    grp.position.copy(owner.pos).addScaledVector(d, 7).add(V(0, -1.6, 0));
    this.missiles.push({ mesh: grp, p: grp.position, v: d.clone().multiplyScalar(owner.speed + 140), target, life: 9, owner });
    this.env.sfx.missile();
  }

  _damage(pl, amt, byMe) {
    if (pl.dead) return;
    pl.hp -= amt;
    if (pl === this.me) { this.env.sfx.hit(); this.env.ui.flash(); this.shake = 0.28; }
    if (pl.hp <= 0) this._kill(pl, byMe);
  }

  _kill(pl, byMe) {
    pl.dead = true; pl.mesh.visible = false;
    this._explode(pl.pos, 1.5);
    this.env.sfx.explosion(1);
    if (pl.enemy) {
      this.enemies = this.enemies.filter((e) => e !== pl);
      this.planes = this.planes.filter((e) => e !== pl);
      this.group.remove(pl.mesh);
      if (byMe) {
        this.kills++; this.score += 100 * this.wave;
        this.env.ui.banner(`💥 SPLASH ONE! +${100 * this.wave}`, 1400);
      }
      if (this.enemies.length === 0) {
        setTimeout(() => this.me && !this.me.dead && !this.over && this._spawnWave(), 2400);
      }
    } else if (pl === this.me) {
      pl.respawnT = this.kind === 'race' ? 2.5 : 99;
      if (this.kind === 'dogfight') {
        this.over = true;
        this.env.ui.onFinish({ score: this.score, kills: this.kills, wave: this.wave, dead: true });
      } else {
        this.env.ui.banner('💥 CRASHED — RESPAWNING', 2000);
      }
    }
  }

  _explode(pos, sz = 1) {
    const P = this.particles;
    for (let i = 0; i < 65 * sz; i++) {
      const d = V(Math.random() - 0.5, Math.random() - 0.3, Math.random() - 0.5).normalize().multiplyScalar(18 + Math.random() * 85 * sz);
      P.spawn(pos.x, pos.y, pos.z, d.x, d.y, d.z, 0.7 + Math.random() * 1.0, 1.0, 0.52 + Math.random() * 0.35, 0.14, 5);
    }
    for (let i = 0; i < 28; i++) {
      const d = V(Math.random() - 0.5, Math.random() - 0.1, Math.random() - 0.5).multiplyScalar(38);
      P.spawn(pos.x, pos.y, pos.z, d.x, d.y, d.z, 1.8, 0.32, 0.3, 0.3, 0);
    }
  }

  _updateExhaustVisuals(p) {
    const flames = p.mesh.userData.flames || [];
    const on = !p.dead && p.thr > 0.18;
    const ab = p.thr > 0.85;
    const lenScale = 0.35 + p.thr * (ab ? 1.55 : 0.75);
    for (const fl of flames) {
      fl.visible = on;
      if (on) {
        const flicker = 0.94 + Math.sin(this.time * 42 + p.speed) * 0.06;
        fl.scale.set(ab ? 1.12 : 0.85, ab ? 1.12 : 0.85, lenScale * flicker);
      }
    }
    // Supersonic transonic Mach vapor cone around Mach 0.96 - 1.08!
    const cone = p.mesh.userData.machCone;
    if (cone) {
      const mach = p.speed / 340;
      const dist = Math.abs(mach - 1.01);
      const op = dist < 0.08 ? (1 - dist / 0.08) * 0.42 : 0;
      cone.visible = op > 0.01;
      cone.material.opacity = op;
      if (p === this.me) {
        const supersonic = mach >= 1.0;
        if (supersonic && !p.wasSupersonic) {
          this.env.sfx.explosion(0.45);
          this.env.ui.banner('⚡ MACH 1.0 — SONIC BOOM!', 1500);
        }
        p.wasSupersonic = supersonic;
      }
    }
  }

  flyPlayer(p, inp, dt) {
    const sx = 1 - Math.exp(-dt * 9);
    p.stick.p += (inp.pitch - p.stick.p) * sx;
    p.stick.r += (inp.roll - p.stick.r) * sx;
    p.stick.y += (inp.yaw - p.stick.y) * sx;
    p.thr = clamp(p.thr + inp.thrDelta * dt * 0.72, 0, 1);

    const v = p.speed;
    const ag = p.spec.agility;
    const auth = clamp(v / 140, 0.25, 1) * (v > 300 ? 300 / v : 1);
    const stall = clamp((82 - v) / 82, 0, 1);
    const dp = p.stick.p * 1.35 * ag * auth * dt - stall * 0.85 * dt * (p.fwd().y > -0.9 ? 1 : 0);
    const dr = p.stick.r * 2.9 * ag * auth * dt;
    const dy = p.stick.y * 0.45 * ag * auth * dt;

    const dq = new THREE.Quaternion().setFromEuler(new THREE.Euler(-dp, -dy, dr, 'XYZ'));
    p.q.multiply(dq).normalize();

    if (Math.abs(p.stick.r) < 0.05) {
      const up = V(0, 1, 0).applyQuaternion(p.q);
      const left = V(1, 0, 0).applyQuaternion(p.q);
      const roll = Math.atan2(left.y, up.y);
      const lv = new THREE.Quaternion().setFromAxisAngle(V(0, 0, 1), -roll * Math.min(1, dt * 0.95));
      p.q.multiply(lv).normalize();
    }

    const f = p.fwd();
    const ab = Math.max(0, p.thr - 0.85) / 0.15;
    const maxSpd = p.spec.maxSpeed;
    const acc = 36 * p.thr + 38 * ab - 0.00048 * v * v - 9.81 * f.y * 0.88;
    p.speed = clamp(v + acc * dt, 30, maxSpd);
    p.g = 1 + Math.abs(p.stick.p) * (p.speed / 120) * 1.65;
    const sink = Math.pow(clamp((92 - p.speed) / 92, 0, 1), 2) * 65;

    p.prevPos.copy(p.pos);
    p.pos.addScaledVector(f, p.speed * dt);
    p.pos.y -= sink * dt;
    p.vel.copy(f).multiplyScalar(p.speed);

    this._updateExhaustVisuals(p);
    if (p.pos.y < 10 && !p.dead) { p.pos.y = 10; this._kill(p, false); }
  }

  aiRace(p, dt) {
    const gt = this.gates[Math.min(p.gate, this.gates.length - 1)]; if (!gt) return;
    const dir = gt.pos.clone().sub(p.pos).normalize();
    const tq = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().lookAt(V(), dir.clone().negate(), V(0, 1, 0)));
    p.q.rotateTowards(tq, 0.9 * dt);
    const f = p.fwd();
    p.speed += ((235 + 48 * p.skill) - p.speed) * dt * 0.5;
    p.prevPos.copy(p.pos);
    p.pos.addScaledVector(f, p.speed * dt);
    p.thr = 0.92;
    this._updateExhaustVisuals(p);
    if (p.pos.y < 220) p.pos.y += (220 - p.pos.y) * dt * 2;
  }

  aiFight(e, dt) {
    const me = this.me; e.aiT -= dt;
    const to = me.pos.clone().sub(e.pos); const dist = to.length();
    const lead = dist / 950;
    const aim = me.pos.clone().addScaledVector(me.vel, lead).sub(e.pos).normalize();
    let dir = aim.clone();
    const f = e.fwd();
    const ang = Math.acos(clamp(f.dot(aim), -1, 1));
    if (e.jink > 0) {
      e.jink -= dt;
      dir.add(V(Math.sin(e.aiT * 3), Math.cos(e.aiT * 2.3), Math.cos(e.aiT * 3.1)).multiplyScalar(0.7)).normalize();
    } else if (dist < 380 && Math.random() < dt * 0.4) e.jink = 1.6;
    if (e.pos.y < 380) dir.y = Math.max(dir.y, 0.4);
    if (e.pos.y > 2600) dir.y = Math.min(dir.y, -0.2);

    const tq = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().lookAt(V(), dir.clone().negate(), V(0, 1, 0)));
    e.q.rotateTowards(tq, 1.05 * e.skill * dt);
    e.speed += ((dist > 1500 ? 290 : 210 + 30 * e.skill) - e.speed) * dt * 0.6;
    e.pos.addScaledVector(e.fwd(), e.speed * dt);
    e.vel.copy(e.fwd()).multiplyScalar(e.speed);
    e.thr = 0.88;
    this._updateExhaustVisuals(e);

    e.gunCool = (e.gunCool || 0) - dt;
    if (ang < 0.075 && dist < 1050 && e.gunCool <= 0 && !me.dead) {
      e.gunCool = 0.095;
      const d = e.fwd().add(V((Math.random() - 0.5) * 0.02, (Math.random() - 0.5) * 0.02, (Math.random() - 0.5) * 0.02));
      this._fireBullet(e.pos.clone().addScaledVector(e.fwd(), 11), d, e);
    }
    if (e.pos.distanceTo(me.pos) > 9000) {
      e.pos.copy(me.pos).addScaledVector(V(Math.random() - 0.5, 0, Math.random() - 0.5).normalize(), 3400);
    }
  }

  update(dt, input) {
    const { sfx, ui } = this.env; this.frame++; const me = this.me; this.time += dt;
    const now = Date.now(); const remain = this.startAt - now; const racing = remain <= 0;

    if (remain > 0) {
      const label = remain > 2000 ? '3' : remain > 1000 ? '2' : '1';
      if (label !== this.countLabel) { this.countLabel = label; ui.countdown(label); sfx.beep(false); }
    } else if (this.countLabel !== 'GO') {
      this.countLabel = 'GO'; ui.countdown('GO'); sfx.beep(true);
    }

    this.raceTime = racing ? (now - this.startAt) / 1000 : 0;
    if (this.over) input = { pitch: 0, roll: 0, yaw: 0, thrDelta: 0 };

    if (!me.dead) {
      if (racing || this.kind === 'dogfight') this.flyPlayer(me, input, dt);
      else { me.prevPos.copy(me.pos); me.pos.addScaledVector(me.fwd(), 110 * dt); me.speed = 195; this._updateExhaustVisuals(me); }
    } else if (this.kind === 'race' && !this.over) {
      me.respawnT -= dt;
      if (me.respawnT <= 0) this._respawn(me);
    }

    for (const p of [...this.planes]) {
      if (p === me) continue;
      if (p.isAI && p.enemy) this.aiFight(p, dt);
      else if (p.isAI) { if (racing && !p.finished) this.aiRace(p, dt); }
      else if (p.net) {
        const k = 1 - Math.exp(-dt * 12);
        const age = Math.min(0.25, (now - p.net.t) / 1000);
        p.pos.x += (p.net.x + p.net.vx * age - p.pos.x) * k;
        p.pos.y += (p.net.y + p.net.vy * age - p.pos.y) * k;
        p.pos.z += (p.net.z + p.net.vz * age - p.pos.z) * k;
        p.q.slerp(new THREE.Quaternion(p.net.qx, p.net.qy, p.net.qz, p.net.qw), k);
        p.speed = p.net.speed; p.thr = p.net.thr; p.gate = p.net.gate;
        p.finished = p.net.fin; p.finishTime = p.net.ft;
        this._updateExhaustVisuals(p);
      }
    }

    for (const p of this.planes) {
      p.mesh.position.copy(p.pos);
      p.mesh.quaternion.copy(p.q);
    }

    // Silky smooth 3D wingtip contrail ribbons (ZERO square particle artifacts!)
    if (!me.dead && me.trails.length === 2) {
      me.spec.wingtips.forEach(([wx, wy, wz], idx) => {
        const pt = V(wx, wy, wz).applyQuaternion(me.q).add(me.pos);
        me.trails[idx].push(pt.x, pt.y, pt.z);
        me.trails[idx].mat.opacity = clamp((me.g - 1.15) * 0.26 + (me.pos.y > 900 ? 0.22 : 0.08), 0.08, 0.55);
      });
    }

    if (this.kind === 'race') {
      for (const p of this.planes) {
        if (p.net || p.dead || p.finished) continue;
        const gt = this.gates[p.gate]; if (!gt) continue;
        const d0 = p.prevPos.clone().sub(gt.pos).dot(gt.dir);
        const d1 = p.pos.clone().sub(gt.pos).dot(gt.dir);
        if (d0 < 0 && d1 >= 0) {
          const tt = d0 / (d0 - d1);
          const hit = p.prevPos.clone().lerp(p.pos, tt);
          if (hit.distanceTo(gt.pos) < gt.r + 30) {
            p.gate++;
            if (p === me) { sfx.gate(); ui.banner(`GATE ${p.gate}/${this.totalGates}`, 750); }
            if (p.gate >= this.totalGates) {
              p.finished = true; p.finishTime = this.raceTime;
              if (p === me) { sfx.win(true); ui.banner('🏁 COURSE COMPLETE!', 2500); }
            }
          }
        }
      }
      this.gates.forEach((gt, i) => {
        const next = i === me.gate;
        gt.mesh.material.color.setHex(i < me.gate ? 0x2a3a30 : next ? 0x3dff8a : 0xff9a2e);
        gt.mesh.material.opacity = i < me.gate ? 0.2 : 0.95;
        gt.inner.visible = next;
        if (next) gt.mesh.scale.setScalar(1 + Math.sin(this.time * 5) * 0.03);
      });
      if (me.finished && !this.finishedSent) {
        this.finishedSent = true;
        ui.onFinish({ time: me.finishTime });
      }
    } else {
      this._combat(dt, input);
    }

    this._projectiles(dt);
    if (this.frame % 20 === 0) this._updateTiles(false);
    for (const c of this.clouds) {
      const dx = c.position.x - me.pos.x, dz = c.position.z - me.pos.z;
      if (dx > 16000) c.position.x -= 32000; if (dx < -16000) c.position.x += 32000;
      if (dz > 16000) c.position.z -= 32000; if (dz < -16000) c.position.z += 32000;
    }
    this.sky.position.set(me.pos.x, 0, me.pos.z);
    this.base.position.x = me.pos.x; this.base.position.z = me.pos.z;

    sfx.updateJet(me.speed, me.dead ? 0 : me.thr, !me.dead);
    this._camera(dt);
    if (this.frame % 2 === 0) this._hud();
    if (this.frame % 3 === 0) this._radar();
  }

  _respawn(p) {
    const gi = Math.max(0, p.gate - 1); const gt = this.gates[gi];
    if (gt && p.gate > 0) {
      p.pos.copy(gt.pos).addScaledVector(gt.dir, 150);
      p.q.setFromRotationMatrix(new THREE.Matrix4().lookAt(V(), gt.dir.clone().negate(), V(0, 1, 0)));
    } else {
      p.pos.set(Math.sin(this.hdg) * -450, 480, Math.cos(this.hdg) * 450);
      p.q.setFromRotationMatrix(new THREE.Matrix4().lookAt(V(), V(Math.sin(this.hdg), 0, -Math.cos(this.hdg)).negate(), V(0, 1, 0)));
    }
    p.speed = 200; p.thr = 0.7; p.dead = false; p.hp = 100; p.mesh.visible = true;
    p.prevPos.copy(p.pos); this.camQ.copy(p.q);
    for (const tr of p.trails) tr.reset();
  }

  _combat(dt, input) {
    const me = this.me; if (me.dead) return; const sfx = this.env.sfx;
    this.gunCool -= dt;
    if (this.reloadT > 0) { this.reloadT -= dt; if (this.reloadT <= 0) this.missilesLeft = 6; }

    const f = me.fwd(); let best = null, bestA = 0.32;
    for (const e of this.enemies) {
      const to = e.pos.clone().sub(me.pos); const d = to.length();
      if (d > 4800) continue;
      const a = Math.acos(clamp(f.dot(to.normalize()), -1, 1));
      if (a < bestA) { bestA = a; best = e; }
    }
    if (best !== this.lockTarget) { this.lockTarget = best; me.lockT = 0; }
    else if (best) { const prev = me.lockT; me.lockT += dt; if (prev < 1 && me.lockT >= 1) sfx.lock(); }
    if (!best) me.lockT = 0;

    if (input.fire && this.gunCool <= 0) {
      this.gunCool = 0.055;
      const jit = () => (Math.random() - 0.5) * 0.008;
      for (const s of [-1, 1]) {
        const o = V(s * 1.4, -0.2, 8).applyQuaternion(me.q).add(me.pos);
        this._fireBullet(o, f.clone().add(V(jit(), jit(), jit())).normalize(), me);
      }
      sfx.gun();
    }
    if (input.missile && this.missilesLeft > 0) {
      input.missile = false; this.missilesLeft--;
      this._fireMissile(me, me.lockT >= 1 ? this.lockTarget : null);
      if (this.missilesLeft === 0) this.reloadT = 8;
    }
    if (me.pos.y < 140 && me.vel.y < -25 && this.frame % 10 === 0) sfx.warn();
    if (me.hp < 100) me.hp = Math.min(100, me.hp + dt * 1.4);
  }

  _projectiles(dt) {
    const me = this.me, sfx = this.env.sfx; const targets = this.planes;
    for (let i = this.bullets.length - 1; i >= 0; i--) {
      const b = this.bullets[i]; const prev = b.p.clone();
      b.p.addScaledVector(b.v, dt); b.life -= dt;
      let dead = b.life <= 0 || b.p.y < 0;
      if (!dead) for (const t of targets) {
        if (t === b.owner || t.dead || this.kind === 'race') continue;
        if (b.owner === me ? !t.enemy : t !== me) continue;
        const seg = b.p.clone().sub(prev); const l2 = seg.lengthSq() || 1;
        const tt = clamp(t.pos.clone().sub(prev).dot(seg) / l2, 0, 1);
        const cp = prev.clone().addScaledVector(seg, tt);
        if (cp.distanceTo(t.pos) < (t === me ? 10 : 16)) {
          dead = true; this._damage(t, t === me ? 5 : 9, b.owner === me);
          if (!t.dead && b.owner === me) sfx.hit();
          this.particles.spawn(cp.x, cp.y, cp.z, 0, 4, 0, 0.35, 1, 0.82, 0.3, 0);
          break;
        }
      }
      if (dead) this.bullets.splice(i, 1);
    }

    for (let i = 0; i < this.MAXB; i++) {
      const b = this.bullets[i]; const k = i * 6;
      if (b) {
        this.bPos[k] = b.p.x; this.bPos[k + 1] = b.p.y; this.bPos[k + 2] = b.p.z;
        const t = b.v.clone().normalize().multiplyScalar(-28);
        this.bPos[k + 3] = b.p.x + t.x; this.bPos[k + 4] = b.p.y + t.y; this.bPos[k + 5] = b.p.z + t.z;
      } else {
        this.bPos.fill(0, k, k + 6);
      }
    }
    this.bGeo.attributes.position.needsUpdate = true;

    for (let i = this.missiles.length - 1; i >= 0; i--) {
      const m = this.missiles[i]; m.life -= dt;
      let boom = m.life <= 0 || m.p.y < 3;
      if (m.target && !m.target.dead) {
        const want = m.target.pos.clone().addScaledVector(m.target.vel, 0.4).sub(m.p).normalize();
        const cur = m.v.clone().normalize();
        const ang = Math.acos(clamp(cur.dot(want), -1, 1));
        const turn = Math.min(ang, 2.8 * dt);
        if (ang > 1e-4) cur.lerp(want, turn / ang).normalize();
        m.v.copy(cur).multiplyScalar(Math.min(540, m.v.length() + 170 * dt));
      } else {
        m.v.multiplyScalar(1 + 0.2 * dt);
      }
      m.p.addScaledVector(m.v, dt);
      m.mesh.lookAt(m.p.clone().add(m.v));
      if (this.frame % 2 === 0) {
        this.particles.spawn(m.p.x, m.p.y, m.p.z, 0, 0, 0, 0.55, 0.9, 0.85, 0.8, 0);
        this.particles.spawn(m.p.x, m.p.y, m.p.z, 0, 0, 0, 0.14, 1, 0.65, 0.25, 0);
      }
      if (m.target && !m.target.dead && m.p.distanceTo(m.target.pos) < 24) {
        boom = true;
        this._damage(m.target, 75, m.owner === me);
      }
      if (boom) {
        this._explode(m.p, 0.55); sfx.explosion(0.5);
        this.group.remove(m.mesh); this.missiles.splice(i, 1);
      }
    }
  }

  _camera(dt) {
    const me = this.me, cam = this.camera;
    if (this.shake > 0) this.shake -= dt;
    if (me.dead) { cam.position.y += dt * 3; return; }
    this.camQ.slerp(me.q, 1 - Math.exp(-dt * (this.camMode === 2 ? 40 : 4.8)));
    const isAirliner = me.spec.id === 'a350';
    const fx = isAirliner
      ? [V(0, 11, -46), V(0, 18, -76), V(0, 2.2, 13)][this.camMode]
      : [V(0, 6.2, -28), V(0, 10.5, -52), V(0, 1.5, 4.5)][this.camMode];
    const pos = fx.clone().applyQuaternion(this.camQ).add(me.pos);
    cam.position.copy(pos);
    if (this.shake > 0) cam.position.add(V(Math.random() - 0.5, Math.random() - 0.5, Math.random() - 0.5).multiplyScalar(1.8));
    cam.quaternion.copy(this.camQ).multiply(FLIP);
    if (this.camMode < 2) {
      const look = me.pos.clone().addScaledVector(V(0, 0, 1).applyQuaternion(this.camQ), 70).add(V(0, 1, 0).applyQuaternion(this.camQ).multiplyScalar(3.5));
      const up = V(0, 1, 0).applyQuaternion(this.camQ).lerp(V(0, 1, 0), 0.28).normalize();
      cam.up.copy(up); cam.lookAt(look);
    }
    const fov = 64 + (me.speed / 440) * 18 + (me.thr > 0.85 ? 4 : 0);
    if (Math.abs(cam.fov - fov) > 0.1) { cam.fov += (fov - cam.fov) * Math.min(1, dt * 3); cam.updateProjectionMatrix(); }
    me.mesh.visible = this.camMode !== 2;
  }

  toggleCam() { this.camMode = (this.camMode + 1) % 3; }

  _project(v) {
    const p = v.clone().project(this.camera);
    return { x: (p.x * 0.5 + 0.5) * 100, y: (-p.y * 0.5 + 0.5) * 100, behind: p.z > 1 };
  }

  _hud() {
    const me = this.me; const f = me.fwd();
    const hdgDeg = (Math.atan2(f.x, -f.z) * 180 / Math.PI + 360) % 360;
    const h = {
      kind: 'air', mode: this.kind, kmh: Math.round(me.speed * 3.6),
      mach: (me.speed / 340).toFixed(2), alt: Math.round(me.pos.y),
      thr: me.thr, hdg: Math.round(hdgDeg), g: me.g.toFixed(1),
      hp: Math.round(me.hp), time: this.raceTime,
      pullUp: me.pos.y < 160 && me.vel.y < -28, ab: me.thr > 0.85
    };
    if (this.kind === 'race') {
      h.gate = me.gate; h.gates = this.totalGates;
      const gt = this.gates[me.gate];
      const order = [...this.planes].sort((a, b) =>
        (b.finished - a.finished) ||
        (a.finished && b.finished ? a.finishTime - b.finishTime : (b.gate - a.gate) || (this._dToGate(a) - this._dToGate(b)))
      );
      h.pos = order.indexOf(me) + 1; h.total = this.planes.length; this.order = order;
      if (gt) { const pr = this._project(gt.pos); h.target = { ...pr, dist: Math.round(me.pos.distanceTo(gt.pos)) }; }
    } else {
      h.score = this.score; h.kills = this.kills; h.wave = this.wave;
      h.missiles = this.missilesLeft; h.reload = this.reloadT > 0;
      h.lock = this.lockTarget ? Math.min(1, me.lockT) : 0;
      h.pip = this._project(me.pos.clone().addScaledVector(me.fwd(), 900));
      h.enemies = this.enemies.map((e) => ({
        ...this._project(e.pos),
        dist: Math.round(e.pos.distanceTo(me.pos)),
        locked: e === this.lockTarget && me.lockT >= 1
      }));
    }
    this.env.ui.hud(h);
  }

  _dToGate(p) { const g = this.gates[p.gate]; return g ? p.pos.distanceTo(g.pos) : 0; }

  _prepRadar() { this.radar = this.env.minimapCanvas; this.rctx = this.radar ? this.radar.getContext('2d') : null; }

  _radar() {
    if (!this.rctx) return;
    const g = this.rctx, S = g.canvas.width, c = S / 2, R = 4500, me = this.me;
    g.clearRect(0, 0, S, S);
    g.strokeStyle = 'rgba(120,255,200,0.45)'; g.lineWidth = 1.5;
    g.beginPath(); g.arc(c, c, c - 3, 0, 7); g.stroke();
    g.beginPath(); g.arc(c, c, c / 2, 0, 7); g.stroke();
    const f = me.fwd(); const yaw = Math.atan2(f.x, -f.z);
    const dot = (wx, wz, col, r, sq) => {
      const dx = wx - me.pos.x, dz = wz - me.pos.z;
      const rx = dx * Math.cos(yaw) + dz * Math.sin(yaw);
      const rz = -dx * Math.sin(yaw) + dz * Math.cos(yaw);
      let px = rx / R * c, py = rz / R * c;
      const m = Math.hypot(px, py); const lim = c - 6;
      if (m > lim) { px *= lim / m; py *= lim / m; }
      g.fillStyle = col; g.beginPath();
      if (sq) g.rect(c + px - r, c + py - r, r * 2, r * 2);
      else g.arc(c + px, c + py, r, 0, 7);
      g.fill();
    };
    if (this.kind === 'race') {
      const gt = this.gates[me.gate];
      if (gt) dot(gt.pos.x, gt.pos.z, '#3dff8a', 5, true);
      for (const p of this.planes) if (p !== me) dot(p.pos.x, p.pos.z, '#' + p.color.getHexString(), 3.5);
    } else {
      for (const e of this.enemies) dot(e.pos.x, e.pos.z, '#ff4a3d', 4);
    }
    g.fillStyle = '#fff'; g.beginPath(); g.moveTo(c, c - 8); g.lineTo(c - 5, c + 6); g.lineTo(c + 5, c + 6); g.fill();
  }

  getNetState() {
    const m = this.me;
    return {
      x: +m.pos.x.toFixed(1), y: +m.pos.y.toFixed(1), z: +m.pos.z.toFixed(1),
      vx: +m.vel.x.toFixed(1), vy: +m.vel.y.toFixed(1), vz: +m.vel.z.toFixed(1),
      qx: +m.q.x.toFixed(4), qy: +m.q.y.toFixed(4), qz: +m.q.z.toFixed(4), qw: +m.q.w.toFixed(4),
      speed: +m.speed.toFixed(1), thr: +m.thr.toFixed(2), gate: m.gate, fin: m.finished, ft: m.finishTime
    };
  }

  applyNet(id, st) {
    const p = this.planes.find((k) => k.id === id);
    if (p && !p.isLocal) {
      if (!p.net) { p.pos.set(st.x, st.y, st.z); p.q.set(st.qx, st.qy, st.qz, st.qw); }
      p.net = { ...st, t: Date.now() };
    }
  }

  standings() {
    const arr = this.order || this.planes;
    return arr.map((p) => ({
      id: p.id, name: p.name, color: '#' + p.color.getHexString(),
      finished: p.finished, time: p.finishTime, best: null, gate: p.gate
    }));
  }

  dispose() {
    for (const p of this.planes) for (const tr of p.trails) tr.dispose();
    for (const m of this.tiles.values()) {
      m.userData.alive = false;
      if (m.material.map) m.material.map.dispose();
    }
    this.tiles.clear();
    this.scene.remove(this.group);
    this.group.traverse((o) => { if (o.geometry) o.geometry.dispose(); });
    this.scene.fog = null;
    this.camera.up.set(0, 1, 0);
    this.camera.near = 0.35; this.camera.far = 9000; this.camera.updateProjectionMatrix();
    this.env.sfx.stopAll();
  }
}
