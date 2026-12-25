import { THREE, clamp, wrapPi, mulberry32, skyDome, noiseTexture } from './common.js';
import { R_EARTH } from './data.js';
import { createCarModel, CAR_CATALOG } from './models.js';

const STEP = 6;
const HALF = 7.4; // 14.8m FIA circuit width
const L = 3.6;
const STREET = new Set(['monaco', 'marina', 'albert']);
const NIGHT = new Set(['yas', 'marina']);
const SAT_URL = (z, x, y) => `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${y}/${x}`;

function makeSignTex(text, bg = '#111827', fg = '#ffffff', accent = '#e10600') {
  const c = document.createElement('canvas'); c.width = 512; c.height = 128;
  const g = c.getContext('2d');
  g.fillStyle = bg; g.fillRect(0, 0, 512, 128);
  g.fillStyle = accent; g.fillRect(0, 0, 16, 128); g.fillRect(496, 0, 16, 128);
  g.fillStyle = fg; g.font = 'bold 42px Orbitron, sans-serif';
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(text, 256, 66, 448);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 4;
  return t;
}

function makeMarkerTex(num) {
  const c = document.createElement('canvas'); c.width = 128; c.height = 128;
  const g = c.getContext('2d');
  g.fillStyle = '#ffffff'; g.fillRect(0, 0, 128, 128);
  g.strokeStyle = '#111827'; g.lineWidth = 10; g.strokeRect(5, 5, 118, 118);
  g.fillStyle = '#111827'; g.font = 'bold 56px Orbitron, sans-serif';
  g.textAlign = 'center'; g.textBaseline = 'middle';
  g.fillText(String(num), 64, 68);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

class Car {
  constructor(info, isLocal, isAI, color, mesh, vehicleId) {
    this.id = info.id; this.name = info.name; this.color = color;
    this.isLocal = isLocal; this.isAI = isAI; this.mesh = mesh; this.vehicleId = vehicleId;
    this.x = 0; this.z = 0; this.h = 0; this.vx = 0; this.vz = 0; this.steer = 0; this.yaw = 0;
    this.speed = 0; this.vf = 0; this.idx = 0; this.cum = 0; this.lat = 0;
    this.lapNo = 1; this.lapDone = 0; this.finished = false; this.finishTime = null;
    this.best = null; this.lastLap = null; this.lapStart = 0;
    this.ers = 100; this.boosting = false; this.slipstream = false;
    this.slip = 0; this.surface = 'road'; this.skill = 0.92;
    this.net = null; this.throttle = 0; this.brake = 0; this.gear = 1;
  }
}

export class F1Mode {
  constructor(env) {
    this.env = env; this.cars = []; this.me = null;
    this.camMode = 0; this.camH = 0; this.shakeT = 0; this.frame = 0;
    this.gantryLights = [];
  }

  async start(o) {
    const { scene, camera } = this.env;
    this.scene = scene; this.camera = camera; this.circ = o.circuit;
    this.laps = o.laps; this.online = o.online; this.startAt = o.startAt;
    this.night = NIGHT.has(o.circuit.id); this.street = STREET.has(o.circuit.id);
    this.group = new THREE.Group(); scene.add(this.group);

    this._buildSatelliteGround();
    this._buildTrack();
    this._buildTracksideProps();
    this._buildLighting();
    await this._buildCars(o.players, o.localId);

    this.env.particles.clear();
    this.env.particles.points.visible = true;
    this.countStep = -1; this.finishedSent = false; this.raceTime = 0;
    this._prepMinimap();
  }

  // Real ArcGIS World Imagery satellite ground directly aligned to the circuit's real GPS coordinates!
  _buildSatelliteGround() {
    const lat0 = this.circ.lat, lon0 = this.circ.lon;
    const cosLat = Math.cos(lat0 * Math.PI / 180);
    const toLocal = (lat, lon) => ({
      x: (lon - lon0) * Math.PI / 180 * R_EARTH * cosLat,
      z: -(lat - lat0) * Math.PI / 180 * R_EARTH
    });
    const tileXY = (lat, lon, z) => {
      const n = 2 ** z;
      const x = Math.floor((lon + 180) / 360 * n);
      const r = lat * Math.PI / 180;
      const y = Math.floor((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n);
      return { x, y };
    };
    const tileLat = (y, z) => { const n = Math.PI - 2 * Math.PI * y / 2 ** z; return 180 / Math.PI * Math.atan(0.5 * (Math.exp(n) - Math.exp(-n))); };
    const tileLon = (x, z) => x / 2 ** z * 360 - 180;

    // Fallback base ground plane far below
    const fallback = new THREE.Mesh(
      new THREE.PlaneGeometry(35000, 35000),
      new THREE.MeshStandardMaterial({ color: this.night ? 0x101820 : 0x3a5234, roughness: 1 })
    );
    fallback.rotation.x = -Math.PI / 2;
    fallback.position.y = -0.35;
    fallback.receiveShadow = true;
    this.group.add(fallback);

    const loader = new THREE.TextureLoader();
    loader.setCrossOrigin('anonymous');

    // Layer 1: Zoom 13 broad surround (5x5 tiles = ~20km) + Layer 2: Zoom 15 crisp detail (5x5 tiles = ~5km)
    const layers = [
      { z: 13, r: 2, y: -0.22 },
      { z: 15, r: 2, y: -0.11 }
    ];
    for (const L of layers) {
      const c = tileXY(lat0, lon0, L.z);
      for (let dx = -L.r; dx <= L.r; dx++) {
        for (let dy = -L.r; dy <= L.r; dy++) {
          const tx = c.x + dx, ty = c.y + dy;
          const l0 = tileLon(tx, L.z), l1 = tileLon(tx + 1, L.z);
          const a0 = tileLat(ty, L.z), a1 = tileLat(ty + 1, L.z);
          const tl = toLocal(a0, l0), tr = toLocal(a0, l1);
          const bl = toLocal(a1, l0), br = toLocal(a1, l1);
          const geo = new THREE.BufferGeometry();
          geo.setAttribute('position', new THREE.Float32BufferAttribute([
            tl.x, L.y, tl.z, tr.x, L.y, tr.z, bl.x, L.y, bl.z, br.x, L.y, br.z
          ], 3));
          geo.setAttribute('uv', new THREE.Float32BufferAttribute([0, 1, 1, 1, 0, 0, 1, 0], 2));
          geo.setAttribute('normal', new THREE.Float32BufferAttribute([0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0], 3));
          geo.setIndex([0, 2, 1, 1, 2, 3]);
          const mat = new THREE.MeshStandardMaterial({
            color: this.night ? 0x161d2a : 0x364d32,
            roughness: 0.95,
            metalness: 0.0
          });
          const mesh = new THREE.Mesh(geo, mat);
          mesh.receiveShadow = true;
          this.group.add(mesh);
          loader.load(SAT_URL(L.z, tx, ty), (tex) => {
            tex.colorSpace = THREE.SRGBColorSpace;
            tex.anisotropy = 8;
            mat.map = tex;
            mat.color.set(this.night ? 0x3b4860 : 0xffffff);
            mat.needsUpdate = true;
          });
        }
      }
    }
  }

  _buildTrack() {
    const pts = this.circ.pts; const n = pts.length; this.n = n;
    this.P = pts.map((p) => ({ x: p[0], z: p[1] }));
    this.T = []; this.Left = []; this.Hd = [];
    for (let i = 0; i < n; i++) {
      const a = this.P[(i - 1 + n) % n], b = this.P[(i + 1) % n];
      let tx = b.x - a.x, tz = b.z - a.z; const l = Math.hypot(tx, tz) || 1; tx /= l; tz /= l;
      this.T.push({ x: tx, z: tz }); this.Left.push({ x: tz, z: -tx }); this.Hd.push(Math.atan2(tx, tz));
    }
    const kr = new Float32Array(n);
    for (let i = 0; i < n; i++) kr[i] = wrapPi(this.Hd[(i + 2) % n] - this.Hd[(i - 2 + n) % n]) / (4 * STEP);
    this.kappa = new Float32Array(n);
    for (let i = 0; i < n; i++) { let s = 0; for (let k = -4; k <= 4; k++) s += kr[(i + k + n) % n]; this.kappa[i] = s / 9; }

    this.wallOff = this.street ? 11.2 : 18.5;
    this.gravelEnd = this.street ? 10.6 : 17.4;

    this.vprof = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const k = Math.abs(this.kappa[i]);
      this.vprof[i] = k > 0.0045 ? Math.min(98, Math.sqrt(26 / (k - 0.0042))) : 98;
    }
    for (let pass = 0; pass < 3; pass++) {
      for (let i = n * 2; i >= 0; i--) {
        const a = i % n, b = (i + 1) % n;
        this.vprof[a] = Math.min(this.vprof[a], Math.sqrt(this.vprof[b] ** 2 + 2 * 36 * STEP));
      }
    }

    this.hash = new Map(); const cell = 24;
    this.cellKey = (x, z) => Math.floor(x / cell) * 100003 + Math.floor(z / cell);
    for (let i = 0; i < n; i++) { const k = this.cellKey(this.P[i].x, this.P[i].z); (this.hash.get(k) || this.hash.set(k, []).get(k)).push(i); }
    this.nearestOther = (x, z, idx, minGap, radius) => {
      const cx = Math.floor(x / cell), cz = Math.floor(z / cell); let best = Infinity, bi = -1;
      for (let a = -1; a <= 1; a++) for (let b = -1; b <= 1; b++) {
        const arr = this.hash.get((cx + a) * 100003 + (cz + b)); if (!arr) continue;
        for (const j of arr) {
          let d = Math.abs(j - idx); d = Math.min(d, n - d); if (d < minGap) continue;
          const dd = Math.hypot(this.P[j].x - x, this.P[j].z - z);
          if (dd < best) { best = dd; bi = j; }
        }
      }
      return best < radius ? bi : -1;
    };

    const ribbon = (a, b, y, vscale, mask) => {
      const pos = [], uv = [], idx = []; let vi = 0;
      for (let i = 0; i < n; i++) {
        if (mask && !mask(i)) continue;
        const j = (i + 1) % n;
        const pi = this.P[i], pj = this.P[j], li = this.Left[i], lj = this.Left[j];
        pos.push(
          pi.x + li.x * a, y, pi.z + li.z * a,
          pi.x + li.x * b, y, pi.z + li.z * b,
          pj.x + lj.x * a, y, pj.z + lj.z * a,
          pj.x + lj.x * b, y, pj.z + lj.z * b
        );
        const v0 = i * STEP / vscale, v1 = (i + 1) * STEP / vscale;
        uv.push(0, v0, 1, v0, 0, v1, 1, v1);
        idx.push(vi, vi + 1, vi + 2, vi + 1, vi + 3, vi + 2);
        vi += 4;
      }
      const geo = new THREE.BufferGeometry();
      geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
      const nm = new Float32Array(pos.length); for (let i = 1; i < nm.length; i += 3) nm[i] = 1;
      geo.setAttribute('normal', new THREE.BufferAttribute(nm, 3));
      geo.setIndex(idx);
      return geo;
    };
    const mk = (geo, mat) => { const m = new THREE.Mesh(geo, mat); m.receiveShadow = true; this.group.add(m); return m; };

    // Tarmac runoff & gravel traps (leave transparent outside barriers so real satellite world shines through!)
    if (!this.street) {
      const gTex = noiseTexture('#b5a37e', 48, 256, [1, 1], 14);
      for (const s of [1, -1]) mk(ribbon(s * 9.8, s * this.gravelEnd, -0.04, 10), new THREE.MeshStandardMaterial({ map: gTex, roughness: 0.96, side: THREE.DoubleSide }));
      const runoffMat = new THREE.MeshStandardMaterial({ color: 0x3b3e46, roughness: 0.88, side: THREE.DoubleSide });
      for (const s of [1, -1]) mk(ribbon(s * HALF, s * 9.8, -0.02, 10), runoffMat);
    }

    // High-contrast FIA asphalt + subtle sheen
    const aTex = noiseTexture('#26282e', 34, 512, [1, 1], 24);
    mk(ribbon(-HALF, HALF, 0, 16), new THREE.MeshStandardMaterial({ map: aTex, roughness: 0.72, metalness: 0.06, side: THREE.DoubleSide }));

    // Dark rubbered-in racing groove
    const rub = new THREE.MeshStandardMaterial({ color: 0x14161a, roughness: 0.55, transparent: true, opacity: 0.5, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -1 });
    mk(ribbon(-2.5, 2.5, 0.01, 16), rub);

    // Crisp FIA white track-limit lines
    const line = new THREE.MeshBasicMaterial({ color: 0xf8fafc, side: THREE.DoubleSide, polygonOffset: true, polygonOffsetFactor: -2 });
    for (const s of [1, -1]) mk(ribbon(s * (HALF - 0.45), s * (HALF - 0.2), 0.02, 16), line);

    // Red/White FIA Apex Kerbs
    const kc = document.createElement('canvas'); kc.width = 4; kc.height = 4; const kg = kc.getContext('2d');
    kg.fillStyle = '#dc141c'; kg.fillRect(0, 0, 4, 2); kg.fillStyle = '#f8fafc'; kg.fillRect(0, 2, 4, 2);
    const kt = new THREE.CanvasTexture(kc); kt.magFilter = THREE.NearestFilter; kt.wrapS = kt.wrapT = THREE.RepeatWrapping; kt.colorSpace = THREE.SRGBColorSpace;
    const kmat = new THREE.MeshStandardMaterial({ map: kt, roughness: 0.52, side: THREE.DoubleSide });
    const kmask = (sign) => (i) => {
      for (let k = -3; k <= 3; k++) {
        const kk = this.kappa[(i + k + n) % n];
        if (Math.abs(kk) < 0.01 || Math.sign(kk) !== sign) return false;
      }
      return true;
    };
    mk(ribbon(HALF, HALF + 1.45, 0.028, 4.5, kmask(1)), kmat);
    mk(ribbon(-HALF - 1.45, -HALF, 0.028, 4.5, kmask(-1)), kmat);

    // Checkered Start / Finish line + Starting grid boxes
    const cc = document.createElement('canvas'); cc.width = 28; cc.height = 4; const cg = cc.getContext('2d');
    for (let x = 0; x < 28; x++) for (let y = 0; y < 4; y++) { cg.fillStyle = (x + y) % 2 ? '#fff' : '#111'; cg.fillRect(x, y, 1, 1); }
    const ct = new THREE.CanvasTexture(cc); ct.magFilter = THREE.NearestFilter; ct.colorSpace = THREE.SRGBColorSpace;
    const sf = new THREE.Mesh(new THREE.PlaneGeometry(HALF * 2, 2.2), new THREE.MeshBasicMaterial({ map: ct, polygonOffset: true, polygonOffsetFactor: -3 }));
    sf.rotation.x = -Math.PI / 2; sf.rotation.z = -this.Hd[0] + Math.PI; sf.position.set(this.P[0].x, 0.035, this.P[0].z);
    this.group.add(sf);

    // 5-Red-Light FIA Start Gantry
    const gm = new THREE.MeshStandardMaterial({ color: 0x1e222b, metalness: 0.7, roughness: 0.3 });
    const gan = new THREE.Group();
    for (const s of [-1, 1]) {
      const p = new THREE.Mesh(new THREE.BoxGeometry(0.9, 9.5, 0.9), gm);
      p.position.set(s * (HALF + 3.2), 4.75, 0); p.castShadow = true; gan.add(p);
    }
    const beam = new THREE.Mesh(new THREE.BoxGeometry(HALF * 2 + 7.2, 1.8, 1.2), gm);
    beam.position.y = 9.4; beam.castShadow = true; gan.add(beam);
    const bannerMat = new THREE.MeshBasicMaterial({ map: makeSignTex(this.circ.name.toUpperCase().slice(0, 18), '#111827', '#ffffff', '#e10600') });
    const sign = new THREE.Mesh(new THREE.PlaneGeometry(14, 1.5), bannerMat);
    sign.position.set(0, 9.4, -0.64); sign.rotation.y = Math.PI; gan.add(sign);
    const signF = sign.clone(); signF.position.z = 0.64; signF.rotation.y = 0; gan.add(signF);

    // 5 real FIA start light pods hanging beneath the gantry
    this.gantryLights = [];
    for (let i = 0; i < 5; i++) {
      const pod = new THREE.Mesh(new THREE.BoxGeometry(0.65, 1.25, 0.4), gm);
      pod.position.set((i - 2) * 1.45, 7.6, -0.2); gan.add(pod);
      const lampMat = new THREE.MeshBasicMaterial({ color: 0x2a0808 });
      const lamp = new THREE.Mesh(new THREE.CircleGeometry(0.24, 14), lampMat);
      lamp.position.set((i - 2) * 1.45, 7.35, -0.42); lamp.rotation.y = Math.PI;
      gan.add(lamp);
      this.gantryLights.push(lampMat);
    }
    gan.position.set(this.P[0].x, 0, this.P[0].z); gan.rotation.y = this.Hd[0];
    this.group.add(gan);

    // TecPro / Armco safety barriers
    const wallGeo = new THREE.BoxGeometry(0.65, 1.15, STEP + 0.25);
    const wallMat = new THREE.MeshStandardMaterial({ roughness: 0.55, metalness: 0.2 });
    const wallPlaces = [];
    for (let i = 0; i < n; i++) for (const s of [1, -1]) {
      const x = this.P[i].x + this.Left[i].x * s * this.wallOff;
      const z = this.P[i].z + this.Left[i].z * s * this.wallOff;
      if (this.nearestOther(x, z, i, 25, this.wallOff + 6) >= 0) continue;
      wallPlaces.push([x, z, this.Hd[i], i, s]);
    }
    const walls = new THREE.InstancedMesh(wallGeo, wallMat, wallPlaces.length);
    walls.castShadow = true; walls.receiveShadow = true;
    const dum = new THREE.Object3D(); const col = new THREE.Color();
    wallPlaces.forEach((w, k) => {
      dum.position.set(w[0], 0.58, w[1]); dum.rotation.set(0, w[2], 0); dum.updateMatrix();
      walls.setMatrixAt(k, dum.matrix);
      col.set(Math.floor(w[3] / 2) % 2 ? (this.street ? 0xdc141c : 0x1d4ed8) : 0xe5e7eb);
      walls.setColorAt(k, col);
    });
    this.group.add(walls);
  }

  _buildTracksideProps() {
    const n = this.n;
    const metal = new THREE.MeshStandardMaterial({ color: 0x262a34, metalness: 0.65, roughness: 0.35 });
    const concrete = new THREE.MeshStandardMaterial({ color: 0x9ca3af, roughness: 0.85 });

    // Pit complex & grandstands along main straight
    for (let k = 0; k < 5; k++) {
      const i = (n - 46 + k * 14) % n;
      const gx = this.P[i].x - this.Left[i].x * (this.wallOff + 13);
      const gz = this.P[i].z - this.Left[i].z * (this.wallOff + 13);
      if (this.nearestOther(gx, gz, -999, 0, this.wallOff + 8) >= 0) continue;
      const stand = new THREE.Group();
      const base = new THREE.Mesh(new THREE.BoxGeometry(14, 9, 36), concrete);
      base.position.y = 4.5; base.castShadow = true; stand.add(base);
      const roof = new THREE.Mesh(new THREE.BoxGeometry(17, 0.7, 38), metal);
      roof.position.set(-1.5, 11.5, 0); roof.rotation.z = 0.1; roof.castShadow = true; stand.add(roof);
      const fascia = new THREE.Mesh(new THREE.BoxGeometry(0.4, 1.4, 36), new THREE.MeshBasicMaterial({ color: k % 2 ? 0xe10600 : 0x1d4ed8 }));
      fascia.position.set(7.1, 8.2, 0); stand.add(fascia);
      stand.position.set(gx, 0, gz); stand.rotation.y = this.Hd[i];
      this.group.add(stand);
    }

    // Overhead sponsor / DRS bridges at 3 points around the lap
    const bridgeTitles = ['APEX WORLD GP', 'DRS ZONE', 'PIRELLI · F1'];
    [0.24, 0.55, 0.81].forEach((frac, idx) => {
      const i = Math.floor(frac * n) % n;
      const br = new THREE.Group();
      for (const s of [-1, 1]) {
        const leg = new THREE.Mesh(new THREE.BoxGeometry(0.8, 8.2, 0.8), metal);
        leg.position.set(s * (HALF + 3.2), 4.1, 0); br.add(leg);
      }
      const span = new THREE.Mesh(new THREE.BoxGeometry(HALF * 2 + 7.2, 1.7, 1.1), metal);
      span.position.y = 8.4; br.add(span);
      const signMat = new THREE.MeshBasicMaterial({ map: makeSignTex(bridgeTitles[idx], '#0b1020', '#ffffff', idx === 1 ? '#22c55e' : '#e10600') });
      const front = new THREE.Mesh(new THREE.PlaneGeometry(15, 1.45), signMat);
      front.position.set(0, 8.4, -0.58); front.rotation.y = Math.PI; br.add(front);
      const back = front.clone(); back.position.z = 0.58; back.rotation.y = 0; br.add(back);
      br.position.set(this.P[i].x, 0, this.P[i].z); br.rotation.y = this.Hd[i];
      this.group.add(br);
    });

    // Real 150m / 100m / 50m brake marker boards before sharp corners!
    const mTex = { 150: makeMarkerTex(150), 100: makeMarkerTex(100), 50: makeMarkerTex(50) };
    let lastCorner = -40;
    for (let i = 20; i < n - 10; i++) {
      if (this.vprof[i] < 48 && this.vprof[(i - 12 + n) % n] > 66 && i - lastCorner > 42) {
        lastCorner = i;
        const side = Math.sign(this.kappa[i]) || 1; // outside of the upcoming turn
        for (const dist of [150, 100, 50]) {
          const mi = (i - Math.round(dist / STEP) + n) % n;
          const bx = this.P[mi].x - this.Left[mi].x * side * (HALF + 2.6);
          const bz = this.P[mi].z - this.Left[mi].z * side * (HALF + 2.6);
          const board = new THREE.Mesh(
            new THREE.PlaneGeometry(1.4, 1.4),
            new THREE.MeshBasicMaterial({ map: mTex[dist], side: THREE.DoubleSide })
          );
          board.position.set(bx, 1.0, bz);
          board.rotation.y = this.Hd[mi] + Math.PI;
          this.group.add(board);
        }
      }
    }

    // Stadium floodlights on night circuits (Yas Marina, Marina Bay)
    if (this.night) {
      const dum = new THREE.Object3D();
      const poles = []; for (let i = 0; i < n; i += 14) poles.push(i);
      const pm = new THREE.InstancedMesh(new THREE.CylinderGeometry(0.22, 0.32, 17, 6), metal, poles.length);
      const hm = new THREE.InstancedMesh(new THREE.BoxGeometry(4.2, 0.65, 1.4), new THREE.MeshBasicMaterial({ color: 0xfff5d6 }), poles.length);
      poles.forEach((i, k) => {
        const s = k % 2 ? 1 : -1;
        const x = this.P[i].x + this.Left[i].x * s * (this.wallOff + 3);
        const z = this.P[i].z + this.Left[i].z * s * (this.wallOff + 3);
        dum.position.set(x, 8.5, z); dum.rotation.set(0, 0, 0); dum.updateMatrix(); pm.setMatrixAt(k, dum.matrix);
        dum.position.set(x, 17.2, z); dum.rotation.y = this.Hd[i]; dum.updateMatrix(); hm.setMatrixAt(k, dum.matrix);
      });
      this.group.add(pm, hm);
    }
  }

  _buildLighting() {
    const { scene, camera } = this.env;
    camera.near = 0.35; camera.far = 9000; camera.updateProjectionMatrix();
    this.sky = skyDome(
      this.night
        ? [[0, '#02040d'], [0.46, '#0b1230'], [0.51, '#1a234e'], [1, '#1f2b5c']]
        : [[0, '#1e58b8'], [0.42, '#6ca9ee'], [0.5, '#cde2f9'], [1, '#e8f1fb']],
      6500,
      !this.night
    );
    this.group.add(this.sky);
    scene.fog = new THREE.Fog(this.night ? 0x090f24 : 0xb8d4f2, 320, 3200);
    scene.background = new THREE.Color(this.night ? 0x060a18 : 0xb8d4f2);
    this.hemi = new THREE.HemisphereLight(this.night ? 0x7b8fe0 : 0xd9ecff, this.night ? 0x16202a : 0x4b5c42, this.night ? 1.15 : 1.0);
    this.sun = new THREE.DirectionalLight(this.night ? 0xb7c9ff : 0xfff3de, this.night ? 1.1 : 2.9);
    this.sun.position.set(140, 210, 90);
    this.sun.castShadow = true;
    const sh = this.sun.shadow;
    sh.mapSize.set(this.env.isMobile ? 1024 : 2048, this.env.isMobile ? 1024 : 2048);
    const c = sh.camera; c.left = -65; c.right = 65; c.top = 65; c.bottom = -65; c.near = 10; c.far = 520;
    sh.bias = -0.0004; sh.normalBias = 0.25;
    this.group.add(this.hemi, this.sun, this.sun.target);
  }

  async _buildCars(players, localId) {
    let slot = 0; this.cars = [];
    const spawnCar = async (info, isLocal, isAI, vehicleId, tintHex) => {
      const mesh = await createCarModel(vehicleId, tintHex);
      const spec = CAR_CATALOG.find((x) => x.id === vehicleId) || CAR_CATALOG[0];
      const col = new THREE.Color(spec.tintable && tintHex ? tintHex : spec.color);
      const c = new Car(info, isLocal, isAI, col, mesh, vehicleId);
      const gi = (this.n - 8 - slot * 6 + this.n * 4) % this.n;
      const side = slot % 2 ? 1 : -1;
      c.x = this.P[gi].x + this.Left[gi].x * side * 3.2;
      c.z = this.P[gi].z + this.Left[gi].z * side * 3.2;
      c.h = this.Hd[gi];
      c.idx = gi; c.lastIdx = gi; c.cum = gi - this.n;
      c.skill = 0.90 + (slot % 4) * 0.025;
      slot++;
      this.group.add(c.mesh);
      this.cars.push(c);
      if (isLocal) this.me = c;
      return c;
    };

    for (const p of players) {
      await spawnCar(p, p.id === localId, false, p.vehicle || 'f1-ferrari', p.carColor);
    }

    if (!this.online) {
      const aiGrid = [
        { name: 'Verstappen', vehicle: 'f1-redbull' },
        { name: 'Leclerc', vehicle: 'f1-ferrari' },
        { name: 'Norris', vehicle: 'f1-mclaren' },
        { name: 'Hamilton', vehicle: 'f1-mercedes' }
      ];
      for (let i = 0; i < aiGrid.length; i++) {
        await spawnCar({ id: 'ai' + i, name: aiGrid[i].name }, false, true, aiGrid[i].vehicle, null);
      }
    }

    this.sun.target.position.set(this.me.x, 0, this.me.z);
    this.camH = this.me.h;
  }

  locate(c) {
    const n = this.n; let best = Infinity, bi = c.idx;
    for (let k = -30; k <= 30; k++) {
      const i = (c.idx + k + n) % n;
      const d = (c.x - this.P[i].x) ** 2 + (c.z - this.P[i].z) ** 2;
      if (d < best) { best = d; bi = i; }
    }
    if (best > 60 * 60) {
      best = Infinity;
      for (let i = 0; i < n; i++) {
        const d = (c.x - this.P[i].x) ** 2 + (c.z - this.P[i].z) ** 2;
        if (d < best) { best = d; bi = i; }
      }
    }
    let d = bi - c.lastIdx; if (d > n / 2) d -= n; if (d < -n / 2) d += n;
    if (Math.abs(d) < 40) c.cum += d;
    c.lastIdx = bi; c.idx = bi;
    c.lat = (c.x - this.P[bi].x) * this.Left[bi].x + (c.z - this.P[bi].z) * this.Left[bi].z;
  }

  stepCar(c, inp, dt, canDrive) {
    const sfx = this.env.sfx;
    this.locate(c);
    const off = Math.abs(c.lat);
    let grip = 1, extraDrag = 0; c.surface = 'road';
    if (off > HALF + 1.45) {
      if (this.street) { grip = 0.72; extraDrag = 6; c.surface = 'run'; }
      else if (off < 9.8) { grip = 0.86; extraDrag = 2; c.surface = 'run'; }
      else if (off < this.gravelEnd) { grip = 0.42; extraDrag = 22; c.surface = 'gravel'; }
      else { grip = 0.52; extraDrag = 9; c.surface = 'grass'; }
    } else if (off > HALF) { grip = 0.97; c.surface = 'kerb'; }

    // Realistic slipstream drafting behind any car within 38m ahead!
    c.slipstream = false;
    if (canDrive && c.speed > 35) {
      const fx = Math.sin(c.h), fz = Math.cos(c.h);
      for (const o of this.cars) {
        if (o === c) continue;
        const dx = o.x - c.x, dz = o.z - c.z;
        const ahead = dx * fx + dz * fz;
        const side = Math.abs(dx * fz - dz * fx);
        if (ahead > 4 && ahead < 38 && side < 3.2) { c.slipstream = true; break; }
      }
    }

    const fx = Math.sin(c.h), fz = Math.cos(c.h), lx = Math.cos(c.h), lz = -Math.sin(c.h);
    let vf = c.vx * fx + c.vz * fz, vl = c.vx * lx + c.vz * lz;
    const throttle = canDrive ? inp.throttle : 0;
    const brake = canDrive ? inp.brake : (c.finished ? 0.25 : 1);

    c.boosting = canDrive && inp.boost && c.ers > 1 && throttle > 0.5;
    if (c.boosting) c.ers = Math.max(0, c.ers - 22 * dt);
    else c.ers = Math.min(100, c.ers + (brake > 0.2 ? 15 : 4) * dt);

    const vmax = 95 * (c.boosting ? 1.07 : 1) * (c.slipstream ? 1.045 : 1);
    let a = 0;
    if (throttle > 0) {
      a += Math.min(15, 15 * throttle * (1 - Math.pow(Math.max(0, vf) / vmax, 2.2))) * (c.surface === 'gravel' ? 0.5 : 1)
        + (c.boosting ? 4.5 : 0) + (c.slipstream ? 2.2 : 0);
    }
    if (brake > 0) a -= (vf > 0 ? (31 + vf * 0.28) * brake : 8 * brake);
    a -= 0.00017 * vf * Math.abs(vf) + (vf > 0 ? 0.35 + extraDrag * Math.min(1, vf / 40) : 0);
    vf += a * dt; if (vf < -15) vf = -15;

    const target = clamp(inp.steer, -1, 1);
    c.steer += (target - c.steer) * Math.min(1, dt * (Math.abs(target) > Math.abs(c.steer) ? 7.5 : 11));
    const lock = 0.39 / (1 + Math.pow(Math.abs(vf) / 14, 1.5));
    const gripLat = (26 + 0.0044 * vf * vf) * grip;
    let yaw = -vf * Math.tan(c.steer * lock) / L;
    const cap = 1.25 * gripLat / Math.max(Math.abs(vf), 6);
    yaw = clamp(yaw, -cap, cap);
    c.yaw = yaw; c.h += yaw * dt;

    const slip = Math.abs(vl);
    const maxK = gripLat * dt * 1.6;
    vl -= clamp(vl, -maxK, maxK);
    c.slip = slip;

    const nfx = Math.sin(c.h), nfz = Math.cos(c.h), nlx = Math.cos(c.h), nlz = -Math.sin(c.h);
    c.vx = nfx * vf + nlx * vl; c.vz = nfz * vf + nlz * vl;
    c.x += c.vx * dt; c.z += c.vz * dt; c.speed = Math.hypot(c.vx, c.vz); c.vf = vf;

    this.locate(c);
    const W = this.wallOff - 1.15;
    if (Math.abs(c.lat) > W) {
      const s = Math.sign(c.lat), i = c.idx, ex = Math.abs(c.lat) - W;
      c.x -= this.Left[i].x * s * ex; c.z -= this.Left[i].z * s * ex;
      const vn = (c.vx * this.Left[i].x + c.vz * this.Left[i].z) * s;
      if (vn > 0) {
        c.vx -= this.Left[i].x * s * vn * 1.35; c.vz -= this.Left[i].z * s * vn * 1.35;
        c.vx *= 0.88; c.vz *= 0.88;
        c.h += wrapPi(this.Hd[i] - c.h) * 0.25;
        if (c.isLocal) {
          const k = clamp(vn / 25, 0, 1);
          if (k > 0.12) { sfx.bump(k); this.shakeT = 0.35 * k + 0.1; this.env.ui.banner('💥 BARRIER CONTACT', 700); }
          this._sparks(c, 16 * k + 4);
        }
      }
    }

    const done = Math.floor(c.cum / this.n);
    if (done > c.lapDone && !c.finished) {
      const t = this.raceTime; const lt = t - c.lapStart; c.lapStart = t;
      if (done >= 1 && c.lapDone >= 0) { c.lastLap = lt; if (c.best === null || lt < c.best) c.best = lt; }
      c.lapDone = done; c.lapNo = Math.min(this.laps, done + 1);
      if (done >= this.laps) {
        c.finished = true; c.finishTime = t;
        if (c.isLocal) { sfx.win(true); this.env.ui.banner('🏁 CHEQUERED FLAG!', 2500); }
      } else if (c.isLocal) {
        sfx.lap();
        this.env.ui.banner(done + 1 === this.laps ? 'FINAL LAP! 🔥' : `LAP ${done + 1}/${this.laps}`, 1500);
      }
    } else if (done < c.lapDone) {
      c.lapDone = Math.max(0, done);
    }
    if (c.cum < 0) c.lapStart = this.raceTime;
  }

  _sparks(c, count) {
    const p = this.env.particles;
    for (let i = 0; i < count; i++) {
      p.spawn(c.x + (Math.random() - 0.5), 0.22, c.z + (Math.random() - 0.5),
        (Math.random() - 0.5) * 14, 2 + Math.random() * 6, (Math.random() - 0.5) * 14,
        0.45 + Math.random() * 0.35, 1, 0.72, 0.22, 18);
    }
  }

  aiInput(c) {
    const n = this.n, vf = c.vf || 0;
    const look = (c.idx + 3 + Math.ceil(Math.max(vf, 10) * 0.5 / STEP)) % n;
    const p = this.P[look];
    const lineOff = Math.sin(c.cum * 0.02 + c.skill * 40) * 1.7;
    const tx = p.x + this.Left[look].x * lineOff, tz = p.z + this.Left[look].z * lineOff;
    const want = Math.atan2(tx - c.x, tz - c.z);
    const diff = wrapPi(want - c.h);
    const yawWant = clamp(diff * 2.4, -1.2, 1.2);
    const v = Math.max(Math.abs(vf), 8);
    const delta = Math.atan(L * yawWant / v);
    const lock = 0.39 / (1 + Math.pow(v / 14, 1.5));
    let rb = 1;
    if (this.me) {
      const gap = this.me.cum - c.cum;
      rb = gap > 35 ? 1.05 : gap < -35 ? 0.92 : 1;
    }
    const tv = this.vprof[(c.idx + Math.ceil(v * 0.9 / STEP)) % n] * c.skill * rb;
    const err = tv - vf;
    return { steer: clamp(-delta / lock, -1, 1), throttle: clamp(err / 6, 0, 1), brake: clamp(-err / 12, 0, 1), boost: c.ers > 58 && Math.abs(this.kappa[c.idx]) < 0.003 };
  }

  update(dt, input) {
    const { sfx, ui } = this.env; this.frame++;
    const now = Date.now(); const remain = this.startAt - now;

    // Real 5 Red FIA Starting Lights sequence!
    if (remain > 0) {
      const lit = clamp(5 - Math.floor(remain / 550), 1, 5);
      if (lit !== this.countStep) {
        this.countStep = lit;
        for (let i = 0; i < 5; i++) this.gantryLights[i].color.setHex(i < lit ? 0xff1111 : 0x2a0808);
        ui.countdown('🔴'.repeat(lit) + '⚫'.repeat(5 - lit));
        sfx.beep(false);
      }
    } else if (this.countStep !== 99) {
      this.countStep = 99;
      for (const m of this.gantryLights) m.color.setHex(0x111111);
      ui.countdown('LIGHTS OUT!');
      sfx.beep(true);
    }

    const racing = remain <= 0;
    this.raceTime = racing ? (now - this.startAt) / 1000 : 0;
    const me = this.me;

    for (const c of this.cars) {
      if (c.isLocal) {
        const inp = me.finished ? { steer: 0, throttle: 0, brake: 0.3, boost: false } : input;
        this.stepCar(c, inp, dt, racing && !c.finished); c.throttle = inp.throttle; c.brake = inp.brake;
      } else if (c.isAI) {
        this.stepCar(c, racing ? this.aiInput(c) : { steer: 0, throttle: 0, brake: 1, boost: false }, dt, racing && !c.finished);
      } else if (c.net) {
        const k = 1 - Math.exp(-dt * 14);
        const age = Math.min(0.25, (now - c.net.t) / 1000);
        c.x += (c.net.x + c.net.vx * age - c.x) * k;
        c.z += (c.net.z + c.net.vz * age - c.z) * k;
        c.h += wrapPi(c.net.h - c.h) * k;
        c.steer += (c.net.steer - c.steer) * k;
        c.vx = c.net.vx; c.vz = c.net.vz; c.speed = c.net.speed; c.vf = c.net.speed;
        c.boosting = c.net.boost; c.cum = c.net.cum; c.lapNo = c.net.lap;
        c.finished = c.net.fin; c.finishTime = c.net.ft; c.slip = c.net.slip || 0;
      }

      for (const o of this.cars) if (o !== c && c.isLocal) {
        const dx = c.x - o.x, dz = c.z - o.z, d = Math.hypot(dx, dz);
        if (d < 2.6 && d > 0.01 && Math.abs(c.cum - o.cum) < 3) {
          const nx = dx / d, nz = dz / d, push = (2.6 - d);
          c.x += nx * push * 0.6; c.z += nz * push * 0.6;
          const rel = (c.vx - o.vx) * nx + (c.vz - o.vz) * nz;
          if (rel < 0) {
            c.vx -= nx * rel * 0.8; c.vz -= nz * rel * 0.8;
            if (rel < -4) { sfx.bump(0.6); this.shakeT = 0.25; this._sparks(c, 10); }
          }
        }
      }
      this._poseCar(c, dt);
    }

    const order = [...this.cars].sort((a, b) => (b.finished - a.finished) || (a.finished && b.finished ? a.finishTime - b.finishTime : b.cum - a.cum));
    this.order = order;
    const pos = order.indexOf(me) + 1;

    if (me) {
      const gear = sfx.updateF1(me.speed, me.throttle || 0, me.slip, true) || 1;
      me.gear = gear;
      if (me.surface === 'gravel' && this.frame % 3 === 0 && me.speed > 10) {
        this.env.particles.spawn(me.x + (Math.random() - 0.5) * 1.6, 0.25, me.z + (Math.random() - 0.5) * 1.6,
          (Math.random() - 0.5) * 3, 1.5, (Math.random() - 0.5) * 3, 0.7, 0.55, 0.48, 0.35, -0.4);
      }
      if (me.slip > 5.5 && me.speed > 26 && this.frame % 2 === 0) {
        const sx = Math.cos(me.h), sz = -Math.sin(me.h);
        for (const s of [-1, 1]) {
          this.env.particles.spawn(me.x - Math.sin(me.h) * 1.8 + sx * s * 0.9, 0.22, me.z - Math.cos(me.h) * 1.8 + sz * s * 0.9,
            0, 0.7, 0, 0.55, 0.5, 0.5, 0.52, 0);
        }
      }
      if (me.speed > 76 && this.frame % 4 === 0 && Math.random() < 0.35) {
        // Real F1 titanium plank sparks at high speed!
        this.env.particles.spawn(me.x - Math.sin(me.h) * 2.2, 0.12, me.z - Math.cos(me.h) * 2.2,
          -me.vx * 0.15 + (Math.random() - 0.5) * 3, 1.1, -me.vz * 0.15 + (Math.random() - 0.5) * 3,
          0.28, 1.0, 0.72, 0.24, 10);
      }
      if (!this.wasBoost && me.boosting) sfx.boost();
      this.wasBoost = me.boosting;

      // Live split gap to car ahead or partner
      let gapText = '';
      const refCar = pos > 1 ? order[pos - 2] : (order[1] || null);
      if (refCar && racing) {
        const distM = (me.cum - refCar.cum) * STEP;
        const sec = distM / Math.max(25, me.speed);
        gapText = `${sec >= 0 ? '+' : ''}${sec.toFixed(2)}s ${pos === 1 ? 'AHEAD' : 'TO P' + (pos - 1)}`;
      }

      if (this.frame % 3 === 0) {
        ui.hud({
          kind: 'f1', kmh: Math.round(me.speed * 3.6), gear,
          rpm: clamp(me.speed / 97, 0, 1), lap: me.lapNo, laps: this.laps,
          pos, total: this.cars.length, time: this.raceTime,
          last: me.lastLap, best: me.best, ers: me.ers,
          surface: me.surface, slipstream: me.slipstream, gap: gapText
        });
      }
      this._camera(dt);
      this._minimap();
      if (me.finished && !this.finishedSent) {
        this.finishedSent = true;
        ui.onFinish({ time: me.finishTime, best: me.best });
      }
    }
    this.sun.position.set(me.x + 140, 210, me.z + 90);
    this.sun.target.position.set(me.x, 0, me.z);
    this.sky.position.copy(this.camera.position);
  }

  _poseCar(c, dt) {
    c.mesh.position.set(c.x, 0, c.z);
    c.mesh.rotation.set(0, c.h, 0);
    c.mesh.rotation.z = clamp(-c.yaw * c.speed * 0.0014, -0.04, 0.04);
    const sp = c.speed || 0;
    const wheels = c.mesh.userData.wheels || [];
    for (const w of wheels) {
      w.rotation.x += sp * dt * 2.4;
    }
    if (c.mesh.userData.tailLight) {
      c.mesh.userData.tailLight.visible = c.boosting || c.brake > 0.2 || ((this.frame >> 3) & 1) === 0;
    }
  }

  _camera(dt) {
    const me = this.me, cam = this.camera;
    this.camH += wrapPi(me.h - this.camH) * (1 - Math.exp(-dt * 6.5));
    const sp = me.speed;
    // 0: Close TPP, 1: Far TPP, 2: F1 T-Cam Broadcast Onboard!
    const dist = [7.6, 13.5, 0.55][this.camMode];
    const up = [2.45, 4.2, 1.38][this.camMode];
    const fx = Math.sin(this.camH), fz = Math.cos(this.camH);
    const px = me.x - fx * dist, pz = me.z - fz * dist, py = up + (this.camMode === 2 ? 0 : Math.min(0.85, sp / 115));
    const k = this.camMode === 2 ? 1 : 1 - Math.exp(-dt * 14);
    cam.position.x += (px - cam.position.x) * k;
    cam.position.y += (py - cam.position.y) * k;
    cam.position.z += (pz - cam.position.z) * k;
    if (this.shakeT > 0) {
      this.shakeT -= dt;
      cam.position.x += (Math.random() - 0.5) * 0.35;
      cam.position.y += (Math.random() - 0.5) * 0.25;
    }
    const rough = me.surface === 'gravel' ? 0.22 : me.surface === 'kerb' ? 0.045 : 0.006 * sp / 90;
    cam.position.y += (Math.random() - 0.5) * rough;
    const ahead = this.camMode === 2 ? 42 : 10;
    cam.lookAt(me.x + Math.sin(me.h) * ahead, this.camMode === 2 ? 0.95 : 1.15, me.z + Math.cos(me.h) * ahead);
    const fov = (this.camMode === 2 ? 70 : 58) + (sp / 97) * 20 + (me.boosting ? 4.5 : 0) + (me.slipstream ? 2.5 : 0);
    if (Math.abs(cam.fov - fov) > 0.05) { cam.fov += (fov - cam.fov) * Math.min(1, dt * 4); cam.updateProjectionMatrix(); }
    me.mesh.visible = true; // In T-cam you actually see your real F1 nose, halo & tyres!
  }

  toggleCam() { this.camMode = (this.camMode + 1) % 3; }

  _prepMinimap() {
    const cv = this.env.minimapCanvas; if (!cv) return;
    this.mmCtx = cv.getContext('2d'); const S = cv.width;
    let minX = 1e9, maxX = -1e9, minZ = 1e9, maxZ = -1e9;
    for (const p of this.P) { minX = Math.min(minX, p.x); maxX = Math.max(maxX, p.x); minZ = Math.min(minZ, p.z); maxZ = Math.max(maxZ, p.z); }
    const sc = (S - 18) / Math.max(maxX - minX, maxZ - minZ);
    this.mm = { minX, minZ, sc, ox: (S - (maxX - minX) * sc) / 2, oz: (S - (maxZ - minZ) * sc) / 2 };
    this.mmBase = document.createElement('canvas'); this.mmBase.width = this.mmBase.height = S;
    const g = this.mmBase.getContext('2d');
    g.lineWidth = 4; g.strokeStyle = 'rgba(255,255,255,0.88)'; g.lineJoin = 'round'; g.beginPath();
    this.P.forEach((p, i) => { const x = this.mm.ox + (p.x - minX) * sc, z = this.mm.oz + (p.z - minZ) * sc; i ? g.lineTo(x, z) : g.moveTo(x, z); });
    g.closePath(); g.stroke();
  }

  _minimap() {
    if (!this.mmCtx || this.frame % 2) return;
    const g = this.mmCtx, S = g.canvas.width;
    g.clearRect(0, 0, S, S); g.drawImage(this.mmBase, 0, 0);
    for (const c of this.cars) {
      g.fillStyle = '#' + c.color.getHexString(); g.strokeStyle = '#fff'; g.lineWidth = c.isLocal ? 2.5 : 1;
      g.beginPath();
      g.arc(this.mm.ox + (c.x - this.mm.minX) * this.mm.sc, this.mm.oz + (c.z - this.mm.minZ) * this.mm.sc, c.isLocal ? 5 : 3.5, 0, 7);
      g.fill(); g.stroke();
    }
  }

  getNetState() {
    const c = this.me;
    return {
      x: +c.x.toFixed(2), z: +c.z.toFixed(2), h: +c.h.toFixed(3),
      vx: +c.vx.toFixed(2), vz: +c.vz.toFixed(2), speed: +c.speed.toFixed(1),
      steer: +c.steer.toFixed(2), boost: c.boosting, cum: +c.cum.toFixed(1),
      lap: c.lapNo, fin: c.finished, ft: c.finishTime, slip: +c.slip.toFixed(1)
    };
  }

  applyNet(id, st) {
    const c = this.cars.find((k) => k.id === id);
    if (c && !c.isLocal) {
      if (!c.net) { c.x = st.x; c.z = st.z; c.h = st.h; }
      c.net = { ...st, t: Date.now() };
    }
  }

  standings() {
    return (this.order || this.cars).map((c) => ({
      id: c.id, name: c.name, color: '#' + c.color.getHexString(),
      finished: c.finished, time: c.finishTime, best: c.best
    }));
  }

  dispose() {
    this.scene.remove(this.group);
    this.group.traverse((o) => {
      if (o.geometry) o.geometry.dispose();
      if (o.material) {
        (Array.isArray(o.material) ? o.material : [o.material]).forEach((m) => { if (m.map) m.map.dispose(); m.dispose(); });
      }
    });
    this.scene.fog = null;
    this.env.sfx.stopAll();
  }
}
