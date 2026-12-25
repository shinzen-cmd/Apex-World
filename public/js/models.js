import * as THREE from '../vendor/three.module.js';
import { GLTFLoader } from '../vendor/GLTFLoader.js';
import { DRACOLoader } from '../vendor/DRACOLoader.js';
import { MeshoptDecoder } from '../vendor/meshopt_decoder.module.js';

export const CAR_CATALOG = [
  { id: 'f1-ferrari', name: 'Scuderia Ferrari F1', team: 'Ferrari', color: '#dc0000', url: 'models/f1.glb', targetLen: 5.55, yawFix: 0, kind: 'f1' },
  { id: 'f1-redbull', name: 'Red Bull Racing F1', team: 'Red Bull', color: '#1e3a8a', url: 'models/f1-redbull.glb', targetLen: 5.55, yawFix: 0, kind: 'f1' },
  { id: 'f1-mercedes', name: 'Mercedes-AMG F1', team: 'Mercedes', color: '#00d2be', url: 'models/f1-mercedes.glb', targetLen: 5.55, yawFix: 0, kind: 'f1' },
  { id: 'f1-mclaren', name: 'McLaren Papaya F1', team: 'McLaren', color: '#ff8000', url: 'models/f1-mclaren.glb', targetLen: 5.55, yawFix: 0, kind: 'f1' },
  { id: 'ferrari-gt', name: 'Ferrari 458 Italia GT', team: 'GT Class', color: '#e10600', url: 'models/ferrari.glb', targetLen: 4.55, yawFix: Math.PI, kind: 'gt', tintable: true }
];

export const AIRCRAFT_CATALOG = [
  { id: 'f15', name: 'F-15C Eagle Fighter', role: 'Supersonic · Mach 2.5', url: 'models/f15.glb', targetLen: 19.4, yawFix: Math.PI, maxSpeed: 460, agility: 1.0, hasAfterburner: true, nozzles: [[-0.88, -0.35, -7.8], [0.88, -0.35, -7.8]], wingtips: [[-6.5, -0.1, -3.2], [6.5, -0.1, -3.2]] },
  { id: 'a350', name: 'Airbus A350-900', role: 'Widebody Airliner', url: 'models/a350.glb', targetLen: 34.0, yawFix: -Math.PI / 2, maxSpeed: 310, agility: 0.52, hasAfterburner: false, nozzles: [[-5.6, -1.5, 0.4], [5.6, -1.5, 0.4]], wingtips: [[-16.5, 0.9, -6.5], [16.5, 0.9, -6.5]] }
];

const loader = new GLTFLoader();
const draco = new DRACOLoader();
draco.setDecoderPath('vendor/draco/');
loader.setDRACOLoader(draco);
loader.setMeshoptDecoder(MeshoptDecoder);

const cache = new Map();

function loadRaw(url) {
  if (!cache.has(url)) {
    const p = new Promise((resolve, reject) => {
      loader.load(url, (gltf) => resolve(gltf), undefined, (err) => reject(err));
    });
    cache.set(url, p);
  }
  return cache.get(url);
}

// Create realistic soft volumetric afterburner plume (additive layered shader-like cones, zero square particles!)
function makeAfterburnerPlume(radius = 0.52, length = 5.4) {
  const grp = new THREE.Group();

  // Gradient texture along cone length so exhaust fades smoothly to zero at tip
  const c = document.createElement('canvas'); c.width = 16; c.height = 128;
  const g = c.getContext('2d');
  const gr = g.createLinearGradient(0, 0, 0, 128);
  gr.addColorStop(0, 'rgba(255, 255, 255, 0)');
  gr.addColorStop(0.25, 'rgba(255, 140, 40, 0.55)');
  gr.addColorStop(0.7, 'rgba(255, 200, 110, 0.92)');
  gr.addColorStop(1, 'rgba(180, 230, 255, 1)');
  g.fillStyle = gr; g.fillRect(0, 0, 16, 128);
  const tex = new THREE.CanvasTexture(c);
  tex.colorSpace = THREE.SRGBColorSpace;

  const outer = new THREE.Mesh(
    new THREE.ConeGeometry(radius, length, 16, 1, true),
    new THREE.MeshBasicMaterial({ map: tex, transparent: true, opacity: 0.78, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide })
  );
  outer.rotation.x = -Math.PI / 2;
  outer.position.z = -length * 0.5;
  grp.add(outer);

  const inner = new THREE.Mesh(
    new THREE.ConeGeometry(radius * 0.52, length * 0.65, 12, 1, true),
    new THREE.MeshBasicMaterial({ color: 0xb8eaff, transparent: true, opacity: 0.72, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide })
  );
  inner.rotation.x = -Math.PI / 2;
  inner.position.z = -length * 0.32;
  grp.add(inner);

  grp.visible = false;
  return grp;
}

export async function createCarModel(vehicleId, tintHex = null) {
  const spec = CAR_CATALOG.find((c) => c.id === vehicleId) || CAR_CATALOG[0];
  const gltf = await loadRaw(spec.url);
  const root = gltf.scene.clone(true);

  // Clone materials so tinting/tweaks don't mutate cached originals
  const wheels = [];
  root.traverse((obj) => {
    if (obj.isMesh) {
      obj.castShadow = true;
      obj.receiveShadow = true;
      if (obj.material) {
        obj.material = Array.isArray(obj.material)
          ? obj.material.map((m) => m.clone())
          : obj.material.clone();
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const m of mats) {
          if ('envMapIntensity' in m) m.envMapIntensity = 1.45;
          if (spec.tintable && tintHex && (m.name === 'body' || obj.name === 'body')) {
            m.color.set(tintHex);
            m.metalness = 0.65;
            m.roughness = 0.18;
            if ('clearcoat' in m) { m.clearcoat = 1.0; m.clearcoatRoughness = 0.08; }
          }
        }
      }
      const nm = (obj.name || '').toLowerCase();
      if (nm.includes('rim_') || nm.includes('wheel_')) {
        wheels.push(obj);
      }
    }
  });

  // Normalize scale and ground contact cleanly
  const holder = new THREE.Group();
  const pivot = new THREE.Group();
  pivot.add(root);

  root.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(root);
  const size = new THREE.Vector3();
  const center = new THREE.Vector3();
  box.getSize(size);
  box.getCenter(center);

  // Auto-detect if model's long axis is X instead of Z
  let yaw = spec.yawFix || 0;
  if (size.x > size.z * 1.25 && Math.abs(yaw) < 0.1) {
    yaw += Math.PI / 2;
  }

  const maxHoriz = Math.max(size.x, size.z) || 1;
  const scale = spec.targetLen / maxHoriz;

  root.position.set(-center.x, -box.min.y, -center.z);
  pivot.scale.setScalar(scale);
  pivot.rotation.y = yaw;
  holder.add(pivot);

  // Subtle FIA rear rain/ERS light on F1 cars
  if (spec.kind === 'f1') {
    const tailLight = new THREE.Mesh(
      new THREE.BoxGeometry(0.11, 0.18, 0.05),
      new THREE.MeshBasicMaterial({ color: 0xff1a1a })
    );
    tailLight.position.set(0, 0.44, -spec.targetLen * 0.49);
    holder.add(tailLight);
    holder.userData.tailLight = tailLight;
  }

  // Contact shadow disc under car for realistic grounded look
  const shC = document.createElement('canvas'); shC.width = shC.height = 128;
  const sg = shC.getContext('2d');
  const sgr = sg.createRadialGradient(64, 64, 8, 64, 64, 60);
  sgr.addColorStop(0, 'rgba(0,0,0,0.62)');
  sgr.addColorStop(0.7, 'rgba(0,0,0,0.28)');
  sgr.addColorStop(1, 'rgba(0,0,0,0)');
  sg.fillStyle = sgr; sg.fillRect(0, 0, 128, 128);
  const shTex = new THREE.CanvasTexture(shC);
  const shadow = new THREE.Mesh(
    new THREE.PlaneGeometry(2.6, spec.targetLen * 1.12),
    new THREE.MeshBasicMaterial({ map: shTex, transparent: true, depthWrite: false })
  );
  shadow.rotation.x = -Math.PI / 2;
  shadow.position.y = 0.035;
  holder.add(shadow);

  holder.userData.wheels = wheels;
  holder.userData.spec = spec;
  return holder;
}

export async function createAircraftModel(aircraftId) {
  const spec = AIRCRAFT_CATALOG.find((a) => a.id === aircraftId) || AIRCRAFT_CATALOG[0];
  const gltf = await loadRaw(spec.url);
  const root = gltf.scene.clone(true);

  root.traverse((obj) => {
    if (obj.isMesh) {
      obj.castShadow = false;
      obj.receiveShadow = false;
      if (obj.material) {
        obj.material = Array.isArray(obj.material)
          ? obj.material.map((m) => m.clone())
          : obj.material.clone();
        const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const m of mats) {
          if ('envMapIntensity' in m) m.envMapIntensity = 1.4;
        }
      }
    }
  });

  const holder = new THREE.Group();
  const pivot = new THREE.Group();
  pivot.add(root);

  root.updateMatrixWorld(true);
  const box = new THREE.Box3().setFromObject(root);
  const size = new THREE.Vector3();
  const center = new THREE.Vector3();
  box.getSize(size);
  box.getCenter(center);

  // If the model is Z-up (like A350 where Z is height and Y is length), rotate X by -PI/2 first
  if (size.z < size.y * 0.45 && size.z < size.x * 0.45) {
    root.rotation.x = -Math.PI / 2;
    root.updateMatrixWorld(true);
    box.setFromObject(root);
    box.getSize(size);
    box.getCenter(center);
  }

  const maxHoriz = Math.max(size.x, size.z) || 1;
  const scale = spec.targetLen / maxHoriz;
  root.position.set(-center.x, -center.y, -center.z);
  pivot.scale.setScalar(scale);
  pivot.rotation.y = spec.yawFix || 0;
  holder.add(pivot);

  // Twin volumetric soft-gradient afterburners (fighter jets only; airliners stay clean & realistic)
  const flames = [];
  if (spec.hasAfterburner) {
    for (const [nx, ny, nz] of spec.nozzles) {
      const fl = makeAfterburnerPlume(0.52, 5.8);
      fl.position.set(nx, ny, nz);
      holder.add(fl);
      flames.push(fl);
    }
  }

  // Supersonic Mach vapor cone (visible briefly when crossing Mach 0.96 - 1.08!)
  const coneGeo = new THREE.ConeGeometry(spec.id === 'f15' ? 5.6 : 9, spec.id === 'f15' ? 8 : 12, 28, 1, true);
  const machCone = new THREE.Mesh(
    coneGeo,
    new THREE.MeshBasicMaterial({ color: 0xeef8ff, transparent: true, opacity: 0.0, side: THREE.DoubleSide, depthWrite: false })
  );
  machCone.rotation.x = Math.PI / 2;
  machCone.position.set(0, 0, -1.5);
  holder.add(machCone);

  holder.userData.flames = flames;
  holder.userData.machCone = machCone;
  holder.userData.spec = spec;
  return holder;
}

export function getCarSpec(id) {
  return CAR_CATALOG.find((c) => c.id === id) || CAR_CATALOG[0];
}

export function getAircraftSpec(id) {
  return AIRCRAFT_CATALOG.find((a) => a.id === id) || AIRCRAFT_CATALOG[0];
}
