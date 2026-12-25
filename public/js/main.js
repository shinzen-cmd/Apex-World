import { THREE, clamp, Particles, applyEnvironment } from './common.js';
import { AIRPORTS } from './data.js';
import { Sfx } from './audio.js';
import { F1Mode } from './f1.js';
import { AirMode } from './air.js';
import { CAR_CATALOG, AIRCRAFT_CATALOG, createCarModel, createAircraftModel, getCarSpec, getAircraftSpec } from './models.js';

const COLORS = ['#e10600', '#1e41ff', '#00d2be', '#ff8000', '#a855f7', '#fbbf24'];
const isMobile = matchMedia('(pointer: coarse)').matches || /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
let touchEnabled = isMobile;
let autoGas = isMobile;
const $ = (id) => document.getElementById(id);

const canvas = $('gl');
const renderer = new THREE.WebGLRenderer({ canvas, antialias: !isMobile, powerPreference: 'high-performance' });
renderer.setPixelRatio(Math.min(isMobile ? 1.5 : 2, window.devicePixelRatio || 1));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.12;

const scene = new THREE.Scene();
applyEnvironment(renderer, scene, 1.0);

const camera = new THREE.PerspectiveCamera(58, window.innerWidth / window.innerHeight, 0.35, 9000);
const particles = new Particles(scene, 650);
const sfx = new Sfx();

window.addEventListener('resize', () => {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
  checkRotateHint();
});

// State
let circuits = [];
let screen = 'setup';
let gameMode = 'f1';
let mapId = 'monza';
let laps = 3;
let online = false;
let activeGame = null;
let toastT = null, bannerT = null, countT = null;

const profile = {
  name: localStorage.getItem('aw_name') || '',
  carColor: localStorage.getItem('aw_color') || COLORS[0],
  vehicle: localStorage.getItem('aw_vehicle') || 'f1-ferrari',
  aircraft: localStorage.getItem('aw_aircraft') || 'f15'
};

// Live PBR 3D Showroom in menu background
const showcase = new THREE.Group();
scene.add(showcase);
let showcaseModel = null;
let showcaseKey = '';
let showcaseReqId = 0;

function initShowcaseEnv() {
  showcase.clear();
  scene.background = new THREE.Color(0x090d18);
  scene.fog = new THREE.Fog(0x090d18, 22, 85);

  const floor = new THREE.Mesh(
    new THREE.CircleGeometry(36, 64),
    new THREE.MeshStandardMaterial({ color: 0x111622, metalness: 0.78, roughness: 0.24 })
  );
  floor.rotation.x = -Math.PI / 2;
  floor.receiveShadow = true;
  showcase.add(floor);

  const ring = new THREE.Mesh(
    new THREE.RingGeometry(4.4, 4.65, 64),
    new THREE.MeshBasicMaterial({ color: 0xe10600, transparent: true, opacity: 0.45, side: THREE.DoubleSide })
  );
  ring.rotation.x = -Math.PI / 2; ring.position.y = 0.02;
  showcase.add(ring);

  showcase.add(new THREE.HemisphereLight(0xc2dcff, 0x192030, 1.2));
  const key = new THREE.DirectionalLight(0xfff5e8, 3.0);
  key.position.set(10, 14, 12); key.castShadow = true;
  showcase.add(key);
  const rim = new THREE.DirectionalLight(0x38bdf8, 1.8);
  rim.position.set(-12, 8, -10);
  showcase.add(rim);

  showcaseModel = null;
  showcaseKey = '';
  updateShowcaseModel();
}

async function updateShowcaseModel() {
  if (screen !== 'setup') return;
  const isF1 = gameMode === 'f1';
  const id = isF1 ? profile.vehicle : profile.aircraft;
  const key = `${isF1 ? 'car' : 'air'}:${id}:${isF1 ? profile.carColor : ''}`;
  if (key === showcaseKey) return;
  showcaseKey = key;
  const reqId = ++showcaseReqId;

  const titleEl = $('showroomName');
  const subEl = $('showroomSub');
  if (isF1) {
    const sp = getCarSpec(id);
    titleEl.textContent = sp.name.toUpperCase();
    subEl.textContent = `${sp.team.toUpperCase()} · REAL 3D PBR MODEL`;
  } else {
    const sp = getAircraftSpec(id);
    titleEl.textContent = sp.name.toUpperCase();
    subEl.textContent = `${sp.role.toUpperCase()} · REAL 3D PBR MODEL`;
  }

  try {
    const mdl = isF1
      ? await createCarModel(id, profile.carColor)
      : await createAircraftModel(id);
    if (reqId !== showcaseReqId || screen !== 'setup') return;
    if (showcaseModel) showcase.remove(showcaseModel);
    if (isF1) {
      mdl.scale.setScalar(1.05);
      mdl.position.set(0, 0.02, 0);
    } else {
      const s = id === 'a350' ? 0.2 : 0.34;
      mdl.scale.setScalar(s);
      mdl.position.set(0, 1.85, 0);
      for (const fl of (mdl.userData.flames || [])) fl.visible = true;
    }
    showcaseModel = mdl;
    showcase.add(mdl);
  } catch (err) {
    console.error('Showroom model load error:', err);
  }
}

function toast(msg, ms = 2800) {
  const el = $('toast');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(toastT);
  toastT = setTimeout(() => el.classList.add('hidden'), ms);
}

function banner(msg, ms = 1700) {
  const el = $('banner');
  el.textContent = msg;
  el.classList.remove('hidden');
  clearTimeout(bannerT);
  bannerT = setTimeout(() => el.classList.add('hidden'), ms);
}

function countdown(label) {
  const el = $('count');
  clearTimeout(countT);
  if (!label) { el.classList.add('hidden'); return; }
  el.textContent = label;
  el.classList.remove('hidden');
  if (label === 'GO' || label === 'LIGHTS OUT!') {
    countT = setTimeout(() => el.classList.add('hidden'), 950);
  }
}

function flashHit() {
  const el = $('flash');
  el.classList.add('on');
  setTimeout(() => el.classList.remove('on'), 120);
}

function fmt(sec, msDigits = 3) {
  if (sec === null || sec === undefined || Number.isNaN(sec)) return '—';
  const s = Math.max(0, sec);
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${m}:${r.toFixed(msDigits).padStart(msDigits + 3, '0')}`;
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function checkRotateHint() {
  const show = isMobile && screen === 'play' && window.innerHeight > window.innerWidth;
  $('rotate').classList.toggle('hidden', !show);
}

function syncTouchUI() {
  const active = screen === 'play' && touchEnabled;
  document.body.classList.toggle('touch-on', active);
  $('padBtn').classList.toggle('on', touchEnabled);
  $('tF1').classList.toggle('hidden', !(active && gameMode === 'f1'));
  $('tAir').classList.toggle('hidden', !(active && gameMode !== 'f1'));
  $('autoGasBtn').classList.toggle('hidden', !(active && gameMode === 'f1'));
  $('autoGasBtn').classList.toggle('on', autoGas);
  $('autoGasBtn').textContent = autoGas ? 'GAS: AUTO' : 'GAS: PEDAL';
  $('tGas').classList.toggle('hidden', autoGas);
}

function setScreen(next) {
  screen = next;
  $('setup').classList.toggle('hidden', next !== 'setup');
  $('hud').classList.toggle('hidden', next !== 'play');
  $('results').classList.toggle('hidden', next !== 'results');
  showcase.visible = next === 'setup';
  if (next === 'setup') {
    camera.fov = 48; camera.near = 0.35; camera.far = 220; camera.updateProjectionMatrix();
    applyEnvironment(renderer, scene, 1.15);
    initShowcaseEnv();
  }
  syncTouchUI();
  checkRotateHint();
}

// Networking
const net = new window.NetClient({
  onRoomJoined: (msg) => {
    online = true;
    $('homeActions').classList.add('hidden');
    $('roomActions').classList.remove('hidden');
    renderRoom(msg.room);
    history.replaceState(null, '', `${location.pathname}?room=${msg.room.code}`);
  },
  onRoomUpdate: (room) => {
    if (screen === 'setup') renderRoom(room);
  },
  onRoomLeft: () => {
    online = false;
    $('homeActions').classList.remove('hidden');
    $('roomActions').classList.add('hidden');
    history.replaceState(null, '', location.pathname);
    syncSetupButtons(true);
    stopGame();
    setScreen('setup');
  },
  onOpponentLeft: (msg) => {
    toast(`${msg.name || 'Partner'} left the room`);
    if (screen !== 'setup') { stopGame(); setScreen('setup'); }
    renderRoom(msg.room);
  },
  onRaceCountdown: (msg) => {
    online = true;
    gameMode = msg.settings.mode || 'f1';
    mapId = msg.settings.map || (gameMode === 'f1' ? 'monza' : 'lhe');
    laps = msg.settings.laps || 3;
    launchGame(msg.room.players, net.playerId, msg.startAt, msg.seed);
  },
  onPlayerState: (msg) => {
    if (activeGame) activeGame.applyNet(msg.playerId, msg.state);
  },
  onEmoji: (msg) => {
    const sender = net.room?.players.find((p) => p.id === msg.playerId)?.name || 'Partner';
    banner(`📻 ${sender}: ${msg.emoji}`, 2200);
    sfx.click();
  },
  onPlayerFinished: (msg) => {
    if (msg.playerId !== net.playerId) toast('Partner crossed the finish line!', 3000);
  },
  onRaceResults: (msg) => {
    showResults(msg.standings.map((s) => ({
      id: s.id, name: s.name, color: s.carColor, finished: s.finished,
      time: s.finishTime ? s.finishTime / 1000 : null,
      best: s.bestLap ? s.bestLap / 1000 : null
    })));
  },
  onRematchLobby: (room) => {
    stopGame(); setScreen('setup'); renderRoom(room);
  },
  onError: (message) => toast(message, 3200)
});

function syncSetupButtons(canEdit) {
  document.querySelectorAll('#modes button').forEach((b) => {
    b.classList.toggle('active', b.dataset.mode === gameMode);
    b.disabled = !canEdit;
  });
  document.querySelectorAll('#laps button').forEach((b) => {
    b.classList.toggle('active', Number(b.dataset.laps) === laps);
    b.disabled = !canEdit;
  });
  $('lapsRow').classList.toggle('hidden', gameMode !== 'f1');
  renderVehicleList();
  renderMapList(canEdit);
  updateShowcaseModel();
}

function renderVehicleList() {
  const wrap = $('vehicles');
  wrap.innerHTML = '';
  const isF1 = gameMode === 'f1';
  $('vehLabel').textContent = isF1 ? 'Select Real 3D Car' : 'Select Real 3D Aircraft';
  const items = isF1 ? CAR_CATALOG : AIRCRAFT_CATALOG;
  const activeId = isF1 ? profile.vehicle : profile.aircraft;

  for (const item of items) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = item.id === activeId ? 'active' : '';
    const dotColor = item.color || (item.id === 'f15' ? '#38bdf8' : '#e2e8f0');
    const sub = isF1 ? item.team : item.role;
    b.innerHTML = `<i class="vdot" style="background:${dotColor}"></i><div><b>${escapeHtml(item.name)}</b><small>${escapeHtml(sub)}</small></div>`;
    b.addEventListener('click', () => {
      sfx.click();
      if (isF1) {
        profile.vehicle = item.id;
        localStorage.setItem('aw_vehicle', item.id);
        if (online) net.send({ type: 'update_profile', vehicle: item.id });
      } else {
        profile.aircraft = item.id;
        localStorage.setItem('aw_aircraft', item.id);
        if (online) net.send({ type: 'update_profile', aircraft: item.id });
      }
      renderVehicleList();
      updateShowcaseModel();
    });
    wrap.appendChild(b);
  }
}

function renderMapList(canEdit = true) {
  const wrap = $('maps');
  wrap.innerHTML = '';
  const isF1 = gameMode === 'f1';
  $('mapLabel').textContent = isF1 ? 'Real F1 Circuit (Satellite Earth)' : 'Real-World Airport (3D Terrain + Satellite)';
  const items = isF1 ? circuits : AIRPORTS;
  if (!items.some((x) => x.id === mapId) && items.length) mapId = items[0].id;

  for (const item of items) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = item.id === mapId ? 'active' : '';
    b.disabled = !canEdit;
    const sub = isF1 ? item.country : item.code;
    const meta = isF1 ? `${(item.length / 1000).toFixed(2)} km` : `${item.lat.toFixed(1)}°, ${item.lon.toFixed(1)}°`;
    b.innerHTML = `<div><b>${escapeHtml(item.name)}</b><small>${escapeHtml(sub)}</small></div><span class="meta">${meta}</span>`;
    b.addEventListener('click', () => {
      sfx.click();
      mapId = item.id;
      if (online) net.send({ type: 'update_settings', map: mapId });
      else renderMapList(true);
    });
    wrap.appendChild(b);
  }
}

function renderRoom(room) {
  if (!room) return;
  const isHost = room.hostId === net.playerId;
  $('roomCode').textContent = room.code;
  gameMode = room.settings.mode || 'f1';
  mapId = room.settings.map || (gameMode === 'f1' ? 'monza' : 'lhe');
  laps = room.settings.laps || 3;
  syncSetupButtons(isHost);

  const wrap = $('players');
  wrap.innerHTML = '';
  for (let i = 0; i < 2; i++) {
    const p = room.players[i];
    const div = document.createElement('div');
    if (!p) {
      div.className = 'pcard empty';
      div.textContent = 'Waiting for partner…';
    } else {
      div.className = `pcard${p.ready ? ' ready' : ''}`;
      const you = p.id === net.playerId ? ' (You)' : '';
      const ride = gameMode === 'f1' ? getCarSpec(p.vehicle).team : getAircraftSpec(p.aircraft).name.split(' ')[0];
      div.innerHTML = `<div class="pdot" style="background:${p.carColor}"></div><div><div class="pname">${escapeHtml(p.name)}${you}</div><div class="pstat">${ride} · ${p.ready ? 'READY' : 'Lobby'}</div></div>`;
    }
    wrap.appendChild(div);
  }

  const me = room.players.find((p) => p.id === net.playerId);
  $('readyBtn').textContent = me && me.ready ? 'CANCEL READY' : 'READY';
  $('startBtn').classList.toggle('hidden', !(isHost && room.players.length === 2));
  $('roomHint').textContent = room.players.length < 2
    ? 'Tap Copy Invite Link and send it to her phone!'
    : 'Both racers ready! Tap READY or START NOW.';
}

function stopGame() {
  if (activeGame) { activeGame.dispose(); activeGame = null; }
  sfx.stopAll();
  particles.clear();
  countdown('');
  $('banner').classList.add('hidden');
  $('enemies').innerHTML = '';
}

async function launchGame(players, localId, startAt, seed) {
  sfx.unlock();
  stopGame();
  $('loadingText').textContent = gameMode === 'f1'
    ? 'Loading Real 3D F1 Cars & Satellite Circuit…'
    : 'Loading Real 3D Aircraft & 3D Earth Terrain…';
  $('loading').classList.remove('hidden');

  try {
    applyEnvironment(renderer, scene, 1.0);
    const env = {
      scene, camera, particles, sfx, isMobile,
      minimapCanvas: gameMode === 'f1' ? $('mm') : $('mmA'),
      ui: { banner, countdown, flash: flashHit, hud: renderHud, onFinish: handleFinish }
    };

    if (gameMode === 'f1') {
      particles.mat.size = 1.6;
      const circuit = circuits.find((c) => c.id === mapId) || circuits[0];
      activeGame = new F1Mode(env);
      await activeGame.start({ circuit, laps, online, startAt, players, localId });
      $('hudF1').classList.remove('hidden');
      $('hudAir').classList.add('hidden');
    } else {
      // Soft radial smoke/explosion particles (NEVER square blinking thrust!)
      particles.mat.size = 9.0;
      const airport = AIRPORTS.find((a) => a.id === mapId) || AIRPORTS[0];
      activeGame = new AirMode(env);
      await activeGame.start({
        airport, kind: gameMode === 'air' ? 'race' : 'dogfight',
        online, startAt, seed, players, localId
      });
      $('hudF1').classList.add('hidden');
      $('hudAir').classList.remove('hidden');
    }
    setScreen('play');
  } catch (err) {
    console.error('Launch failed:', err);
    toast('Model load failed — check connection');
    setScreen('setup');
  } finally {
    $('loading').classList.add('hidden');
  }
}

function handleFinish(info) {
  if (online && gameMode !== 'dogfight') {
    net.send({
      type: 'race_finish',
      finishTime: Math.round((info.time || 0) * 1000),
      bestLap: info.best ? Math.round(info.best * 1000) : null,
      driftScore: 0
    });
    return;
  }
  if (gameMode === 'dogfight') {
    showResults([{
      id: 'local', name: profile.name || 'Pilot', color: profile.carColor,
      finished: true, scoreText: `${info.score} pts · ${info.kills} kills · Wave ${info.wave}`
    }], true);
  } else if (activeGame) {
    showResults(activeGame.standings());
  }
}

function showResults(standings, isDogfight = false) {
  setScreen('results');
  const myId = online ? net.playerId : 'local';
  const winner = standings[0];
  const won = !isDogfight && winner && winner.id === myId;
  $('resBadge').textContent = isDogfight ? 'SORTIE COMPLETE' : won ? 'VICTORY!' : 'CHEQUERED FLAG';
  $('resTitle').textContent = isDogfight ? 'Shot Down' : won ? 'P1 Victory! 🏆' : `${winner?.name || 'Rival'} Wins`;
  const loc = gameMode === 'f1'
    ? (circuits.find((c) => c.id === mapId)?.name || '')
    : (AIRPORTS.find((a) => a.id === mapId)?.name || '');
  $('resSub').textContent = gameMode === 'f1' ? `${loc} · ${laps} Laps` : loc;

  const list = $('resList');
  list.innerHTML = '';
  standings.forEach((s, idx) => {
    const row = document.createElement('div');
    row.className = `rrow${idx === 0 ? ' win' : ''}`;
    const right = s.scoreText || (s.finished ? fmt(s.time, 2) : 'DNF');
    const sub = s.best ? `Best lap: ${fmt(s.best, 2)}` : (s.gate !== undefined ? `Gates: ${s.gate}/12` : '');
    row.innerHTML = `<div class="rpos">P${idx + 1}</div><div class="rcol" style="background:${s.color}"></div><div><div class="rname">${escapeHtml(s.name)}</div><div class="rsub">${escapeHtml(sub)}</div></div><div class="rtime">${escapeHtml(right)}</div>`;
    list.appendChild(row);
  });
}

function renderHud(h) {
  if (h.kind === 'f1') {
    $('f1Pos').textContent = `P${h.pos}/${h.total}`;
    $('f1Lap').textContent = `LAP ${h.lap}/${h.laps}`;
    $('f1Gap').textContent = h.gap || '';
    $('f1Time').textContent = fmt(h.time, 3);
    $('f1Last').textContent = `LAST ${fmt(h.last, 3)}`;
    $('f1Best').textContent = `BEST ${fmt(h.best, 3)}`;
    $('f1Kmh').textContent = h.kmh;
    $('f1Gear').textContent = h.kmh < 2 ? 'N' : `G${h.gear}`;
    $('f1Rpm').style.width = `${Math.round(h.rpm * 100)}%`;
    $('f1Ers').style.width = `${Math.round(h.ers)}%`;
    $('slipTag').classList.toggle('hidden', !h.slipstream);
    const off = h.surface === 'gravel' || h.surface === 'grass';
    $('surf').classList.toggle('hidden', !off);
    if (off) $('surf').textContent = h.surface.toUpperCase();
  } else {
    $('aKmh').textContent = h.kmh;
    $('aAlt').textContent = h.alt;
    $('aMach').textContent = h.mach;
    $('aHdg').textContent = String(h.hdg).padStart(3, '0');
    $('aThr').style.height = `${Math.round(h.thr * 100)}%`;
    $('aAb').classList.toggle('hidden', !h.ab);
    $('aHp').style.width = `${clamp(h.hp, 0, 100)}%`;
    $('pullup').classList.toggle('hidden', !h.pullUp);

    if (h.mode === 'race') {
      $('aPos').textContent = `GATE ${h.gate}/${h.gates}`;
      $('aSub').textContent = `P${h.pos}/${h.total}`;
      $('aTime').textContent = fmt(h.time, 1);
      $('aScore').textContent = `${h.g} G`;
      $('aMsl').textContent = 'AIR RACE';
      $('pip').classList.add('hidden');
      $('enemies').innerHTML = '';
      const t = $('tgt');
      if (h.target && !h.target.behind) {
        t.classList.remove('hidden');
        t.style.left = `${clamp(h.target.x, 5, 95)}%`;
        t.style.top = `${clamp(h.target.y, 8, 92)}%`;
        $('tgtD').textContent = `${h.target.dist}m`;
      } else {
        t.classList.add('hidden');
      }
    } else {
      $('aPos').textContent = `WAVE ${h.wave}`;
      $('aSub').textContent = `KILLS ${h.kills}`;
      $('aTime').textContent = `${h.score} PTS`;
      $('aScore').textContent = `${h.g} G`;
      $('aMsl').textContent = h.reload ? 'RELOADING…' : `MSL ${h.missiles}/6`;
      $('tgt').classList.add('hidden');
      const pip = $('pip');
      if (h.pip && !h.pip.behind) {
        pip.classList.remove('hidden');
        pip.style.left = `${h.pip.x}%`; pip.style.top = `${h.pip.y}%`;
      } else { pip.classList.add('hidden'); }
      const ew = $('enemies'); ew.innerHTML = '';
      for (const e of h.enemies || []) {
        if (e.behind || e.x < -5 || e.x > 105 || e.y < -5 || e.y > 105) continue;
        const d = document.createElement('div');
        d.className = `etgt${e.locked ? ' locked' : ''}`;
        d.style.left = `${e.x}%`; d.style.top = `${e.y}%`;
        d.innerHTML = `<span>${e.locked ? 'LOCK ' : ''}${e.dist}m</span>`;
        ew.appendChild(d);
      }
    }
  }
}

// Input
const keys = new Set();
const touch = { left: false, right: false, brake: false, gas: false, boost: false, thrUp: false, thrDn: false, fire: false, missile: false, stickX: 0, stickY: 0 };

// Auto-enable touch controls on the very first touch gesture on any device!
window.addEventListener('touchstart', () => {
  if (!touchEnabled) {
    touchEnabled = true;
    autoGas = true;
    syncTouchUI();
  }
}, { passive: true, once: true });

window.addEventListener('keydown', (e) => {
  if (document.activeElement && document.activeElement.tagName === 'INPUT') return;
  if (['ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Space'].includes(e.code)) e.preventDefault();
  sfx.unlock();
  keys.add(e.code);
  if (screen === 'play') {
    if (e.code === 'KeyC' && activeGame) activeGame.toggleCam();
    if (e.code === 'KeyF') touch.missile = true;
  }
});
window.addEventListener('keyup', (e) => keys.delete(e.code));
window.addEventListener('blur', () => { keys.clear(); Object.assign(touch, { left: false, right: false, brake: false, boost: false, thrUp: false, thrDn: false, fire: false, stickX: 0, stickY: 0 }); });

function readInput() {
  if (gameMode === 'f1') {
    let steer = 0;
    if (keys.has('KeyA') || keys.has('ArrowLeft') || touch.left) steer -= 1;
    if (keys.has('KeyD') || keys.has('ArrowRight') || touch.right) steer += 1;
    const brake = keys.has('KeyS') || keys.has('ArrowDown') || touch.brake ? 1 : 0;
    const gas = keys.has('KeyW') || keys.has('ArrowUp') || touch.gas;
    const throttle = brake > 0 ? 0 : (gas || (touchEnabled && autoGas) ? 1 : 0);
    const boost = keys.has('Space') || keys.has('ShiftLeft') || touch.boost;
    return { steer, throttle, brake, boost };
  }
  let pitch = touch.stickY;
  if (keys.has('KeyS') || keys.has('ArrowDown')) pitch += 1;
  if (keys.has('KeyW') || keys.has('ArrowUp')) pitch -= 1;
  let roll = touch.stickX;
  if (keys.has('KeyD') || keys.has('ArrowRight')) roll += 1;
  if (keys.has('KeyA') || keys.has('ArrowLeft')) roll -= 1;
  let yaw = 0;
  if (keys.has('KeyE')) yaw += 1;
  if (keys.has('KeyQ')) yaw -= 1;
  let thrDelta = 0;
  if (keys.has('ShiftLeft') || keys.has('ShiftRight') || touch.thrUp) thrDelta += 1;
  if (keys.has('ControlLeft') || keys.has('ControlRight') || touch.thrDn) thrDelta -= 1;
  const fire = keys.has('Space') || touch.fire;
  const missile = touch.missile;
  touch.missile = false;
  return { pitch: clamp(pitch, -1, 1), roll: clamp(roll, -1, 1), yaw, thrDelta, fire, missile };
}

function bindTouchControls() {
  const hold = (id, key) => {
    const el = $(id);
    el.addEventListener('pointerdown', (e) => { e.preventDefault(); sfx.unlock(); touch[key] = true; el.classList.add('on'); });
    const up = () => { touch[key] = false; el.classList.remove('on'); };
    el.addEventListener('pointerup', up); el.addEventListener('pointercancel', up); el.addEventListener('pointerleave', up);
  };
  // Slide-friendly multi-touch steering pad for F1
  const steerPad = $('steerPad'), tLeft = $('tLeft'), tRight = $('tRight');
  let steerPid = null;
  const applySteer = (e) => {
    const r = steerPad.getBoundingClientRect();
    const mid = r.left + r.width * 0.5;
    touch.left = e.clientX < mid;
    touch.right = e.clientX >= mid;
    tLeft.classList.toggle('on', touch.left);
    tRight.classList.toggle('on', touch.right);
  };
  steerPad.addEventListener('pointerdown', (e) => { e.preventDefault(); sfx.unlock(); steerPid = e.pointerId; steerPad.setPointerCapture(steerPid); applySteer(e); });
  steerPad.addEventListener('pointermove', (e) => { if (e.pointerId === steerPid) applySteer(e); });
  const endSteer = (e) => { if (e.pointerId !== steerPid) return; steerPid = null; touch.left = false; touch.right = false; tLeft.classList.remove('on'); tRight.classList.remove('on'); };
  steerPad.addEventListener('pointerup', endSteer);
  steerPad.addEventListener('pointercancel', endSteer);

  hold('tBrake', 'brake'); hold('tGas', 'gas'); hold('tBoost', 'boost');
  hold('tThrUp', 'thrUp'); hold('tThrDn', 'thrDn'); hold('tFire', 'fire');
  $('tMsl').addEventListener('pointerdown', (e) => { e.preventDefault(); sfx.unlock(); touch.missile = true; });

  const stick = $('stick'), knob = $('knob');
  let stickId = null;
  const moveStick = (e) => {
    const r = stick.getBoundingClientRect();
    const cx = r.left + r.width / 2, cy = r.top + r.height / 2, maxR = r.width * 0.42;
    let dx = e.clientX - cx, dy = e.clientY - cy;
    const d = Math.hypot(dx, dy);
    if (d > maxR) { dx = dx / d * maxR; dy = dy / d * maxR; }
    knob.style.transform = `translate(${dx}px, ${dy}px)`;
    touch.stickX = dx / maxR; touch.stickY = dy / maxR;
  };
  stick.addEventListener('pointerdown', (e) => { e.preventDefault(); sfx.unlock(); stickId = e.pointerId; stick.setPointerCapture(stickId); moveStick(e); });
  stick.addEventListener('pointermove', (e) => { if (e.pointerId === stickId) moveStick(e); });
  const resetStick = (e) => { if (e.pointerId !== stickId) return; stickId = null; touch.stickX = 0; touch.stickY = 0; knob.style.transform = 'translate(0,0)'; };
  stick.addEventListener('pointerup', resetStick); stick.addEventListener('pointercancel', resetStick);
}

function readProfile() {
  const n = ($('name').value || '').trim().slice(0, 14) || 'Racer';
  profile.name = n;
  localStorage.setItem('aw_name', n);
  return profile;
}

function renderColors() {
  const wrap = $('colors');
  wrap.innerHTML = '';
  for (const hex of COLORS) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `swatch${profile.carColor === hex ? ' active' : ''}`;
    b.style.background = hex;
    b.addEventListener('click', () => {
      sfx.click();
      profile.carColor = hex;
      localStorage.setItem('aw_color', hex);
      renderColors();
      updateShowcaseModel();
      if (online) net.send({ type: 'update_profile', carColor: hex });
    });
    wrap.appendChild(b);
  }
}

function initUI() {
  $('name').value = profile.name;
  $('name').addEventListener('change', () => {
    readProfile();
    if (online) net.send({ type: 'update_profile', name: profile.name });
  });
  renderColors();
  bindTouchControls();

  document.querySelectorAll('#modes button').forEach((b) => {
    b.addEventListener('click', () => {
      sfx.click();
      gameMode = b.dataset.mode;
      mapId = gameMode === 'f1' ? (circuits[0]?.id || 'monza') : AIRPORTS[0].id;
      if (online) net.send({ type: 'update_settings', mode: gameMode, map: mapId });
      else syncSetupButtons(true);
    });
  });

  document.querySelectorAll('#laps button').forEach((b) => {
    b.addEventListener('click', () => {
      sfx.click();
      laps = Number(b.dataset.laps);
      if (online) net.send({ type: 'update_settings', laps });
      else syncSetupButtons(true);
    });
  });

  document.querySelectorAll('#radioBar .rchip').forEach((b) => {
    b.addEventListener('click', () => {
      sfx.unlock(); sfx.click();
      const msg = b.dataset.msg;
      banner(`📻 You: ${msg}`, 1800);
      if (online) net.send({ type: 'emoji', emoji: msg });
    });
  });

  const toggleMute = () => {
    sfx.unlock(); sfx.setMuted(!sfx.muted);
    const icon = sfx.muted ? '🔇' : '🔊';
    $('muteBtn').textContent = icon; $('hudMute').textContent = icon;
  };
  $('muteBtn').addEventListener('click', toggleMute);
  $('hudMute').addEventListener('click', toggleMute);
  $('camBtn').addEventListener('click', () => { sfx.click(); if (activeGame) activeGame.toggleCam(); });
  $('padBtn').addEventListener('click', () => {
    sfx.click();
    touchEnabled = !touchEnabled;
    if (touchEnabled) autoGas = true;
    syncTouchUI();
    toast(touchEnabled ? 'Touch Controls ON' : 'Touch Controls OFF', 1400);
  });
  $('autoGasBtn').addEventListener('click', () => {
    sfx.click();
    autoGas = !autoGas;
    syncTouchUI();
    toast(autoGas ? 'Auto-Gas ON' : 'Manual Gas Pedal ON', 1400);
  });

  $('soloBtn').addEventListener('click', () => {
    sfx.click(); online = false;
    const p = readProfile();
    launchGame([{ id: 'local', name: p.name, carColor: p.carColor, vehicle: p.vehicle, aircraft: p.aircraft }], 'local', Date.now() + 3100, Math.floor(Math.random() * 1e6));
  });

  $('createBtn').addEventListener('click', () => {
    sfx.click(); const p = readProfile();
    net.send({ type: 'create_room', name: p.name, carColor: p.carColor, vehicle: p.vehicle, aircraft: p.aircraft });
  });

  $('joinBtn').addEventListener('click', () => {
    sfx.click(); const p = readProfile();
    const code = $('code').value.toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
    if (code.length !== 4) { toast('Enter a 4-letter room code'); return; }
    toast(`Joining room ${code}…`, 4000);
    net.send({ type: 'join_room', code, name: p.name, carColor: p.carColor, vehicle: p.vehicle, aircraft: p.aircraft });
  });

  $('code').addEventListener('keydown', (e) => { if (e.key === 'Enter') $('joinBtn').click(); });

  $('copyBtn').addEventListener('click', async () => {
    sfx.click(); const code = $('roomCode').textContent;
    const url = `${location.origin}${location.pathname}?room=${code}`;
    try { await navigator.clipboard.writeText(url); toast('Invite link copied! Send it to her 💌'); }
    catch { toast(`Share code: ${code}`); }
  });

  $('leaveBtn').addEventListener('click', () => { sfx.click(); net.send({ type: 'leave_room' }); });
  $('readyBtn').addEventListener('click', () => {
    sfx.unlock(); sfx.click();
    const me = net.room?.players.find((p) => p.id === net.playerId);
    net.send({ type: 'set_ready', ready: !(me && me.ready) });
  });
  $('startBtn').addEventListener('click', () => { sfx.unlock(); sfx.click(); net.send({ type: 'start_race' }); });

  $('quitBtn').addEventListener('click', () => {
    sfx.click(); stopGame();
    if (online) net.send({ type: 'leave_room' });
    else setScreen('setup');
  });
  $('againBtn').addEventListener('click', () => {
    sfx.click();
    if (online) net.send({ type: 'rematch' });
    else {
      const p = readProfile();
      launchGame([{ id: 'local', name: p.name, carColor: p.carColor, vehicle: p.vehicle, aircraft: p.aircraft }], 'local', Date.now() + 3100, Math.floor(Math.random() * 1e6));
    }
  });
  $('menuBtn').addEventListener('click', () => {
    sfx.click(); stopGame();
    if (online) net.send({ type: 'leave_room' });
    else setScreen('setup');
  });

  const invite = (new URLSearchParams(location.search).get('room') || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
  if (invite.length === 4) {
    $('code').value = invite;
    $('invite').textContent = `Invited to room ${invite} — tap JOIN to enter!`;
    $('invite').classList.remove('hidden');
  }
}

let last = performance.now();
function frame(now) {
  const dt = Math.min(0.05, Math.max(0.001, (now - last) / 1000));
  last = now;

  if (screen === 'setup') {
    const t = now * 0.00042;
    const wide = window.innerWidth > 820;
    const rad = gameMode === 'f1' ? 8.0 : 10.6;
    const offsetX = wide ? -2.8 : 0; // frames vehicle cleanly in the open right showroom!
    camera.position.set(Math.sin(t) * rad + offsetX, gameMode === 'f1' ? 2.35 : 3.5, Math.cos(t) * rad);
    camera.lookAt(offsetX * 0.72, gameMode === 'f1' ? 0.65 : 1.75, 0);
  } else if (screen === 'play' && activeGame) {
    activeGame.update(dt, readInput());
    particles.update(dt);
    if (online) net.sendPlayerState(activeGame.getNetState());
  }

  renderer.render(scene, camera);
  requestAnimationFrame(frame);
}

async function boot() {
  $('loadingText').textContent = 'Loading Real Circuits…';
  $('loading').classList.remove('hidden');
  try {
    const res = await fetch('data/circuits.json');
    circuits = await res.json();
  } catch {
    toast('Failed to load circuits data');
  }
  initUI();
  syncSetupButtons(true);
  setScreen('setup');
  $('loading').classList.add('hidden');
  requestAnimationFrame(frame);
}

boot();
