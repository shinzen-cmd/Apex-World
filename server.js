'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { WebSocketServer, WebSocket } = require('ws');

const PORT = Number(process.env.PORT) || 3000;
const PUBLIC_DIR = path.join(__dirname, 'public');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.glb': 'model/gltf-binary',
  '.gltf': 'model/gltf+json',
  '.wasm': 'application/wasm'
};

const VALID_MODES = new Set(['f1', 'air', 'dogfight']);
const MAP_RE = /^[a-z0-9_-]{2,24}$/;
const ROOM_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const MAX_PLAYERS = 2;

const rooms = new Map();

function generateRoomCode() {
  let code = '';
  do {
    code = '';
    for (let i = 0; i < 4; i++) {
      code += ROOM_CHARS[Math.floor(Math.random() * ROOM_CHARS.length)];
    }
  } while (rooms.has(code));
  return code;
}

function generatePlayerId() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

function sanitizeName(raw, fallback = 'Racer') {
  if (typeof raw !== 'string') return fallback;
  const cleaned = raw.replace(/[\r\n\t<>]/g, '').trim().slice(0, 14);
  return cleaned || fallback;
}

function sanitizeColor(raw) {
  if (typeof raw !== 'string') return '#ff4d6d';
  return /^#[0-9a-fA-F]{6}$/.test(raw) ? raw : '#ff4d6d';
}

function sendJson(ws, payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

function broadcastRoom(room, payload, excludeId = null) {
  const encoded = JSON.stringify(payload);
  for (const player of room.players) {
    if (excludeId && player.id === excludeId) continue;
    if (player.ws.readyState === WebSocket.OPEN) {
      player.ws.send(encoded);
    }
  }
}

function serializeRoom(room) {
  return {
    code: room.code,
    state: room.state,
    hostId: room.hostId,
    settings: { ...room.settings },
    players: room.players.map((p, index) => ({
      id: p.id,
      slot: index,
      name: p.name,
      carColor: p.carColor,
      vehicle: p.vehicle || 'f1-ferrari',
      aircraft: p.aircraft || 'f15',
      ready: p.ready,
      isHost: p.id === room.hostId,
      finished: p.finished,
      finishTime: p.finishTime,
      bestLap: p.bestLap,
      driftScore: p.driftScore
    }))
  };
}

function broadcastRoomUpdate(room) {
  broadcastRoom(room, {
    type: 'room_update',
    room: serializeRoom(room)
  });
}

function clearRoomTimers(room) {
  if (room.resultsTimer) {
    clearTimeout(room.resultsTimer);
    room.resultsTimer = null;
  }
}

function startRace(room) {
  if (room.players.length < 2) return;
  if (room.state === 'countdown' || room.state === 'racing') return;

  clearRoomTimers(room);
  room.state = 'countdown';
  const seed = Math.floor(Math.random() * 1_000_000);
  const startAt = Date.now() + 3400;
  room.raceSeed = seed;
  room.raceStartAt = startAt;

  for (const p of room.players) {
    p.finished = false;
    p.finishTime = null;
    p.bestLap = null;
    p.driftScore = 0;
  }

  broadcastRoom(room, {
    type: 'race_countdown',
    startAt,
    seed,
    settings: { ...room.settings },
    room: serializeRoom(room)
  });

  // Flip server state to racing once countdown finishes (only if still in countdown)
  setTimeout(() => {
    if (rooms.get(room.code) === room && room.state === 'countdown' && room.raceSeed === seed) {
      room.state = 'racing';
    }
  }, 3500);
}

function finalizeResults(room) {
  if (room.state === 'finished') return;
  clearRoomTimers(room);
  room.state = 'finished';

  const standings = room.players
    .map((p) => ({
      id: p.id,
      name: p.name,
      carColor: p.carColor,
      finished: p.finished,
      finishTime: p.finishTime,
      bestLap: p.bestLap,
      driftScore: p.driftScore
    }))
    .sort((a, b) => {
      if (a.finished && b.finished) return a.finishTime - b.finishTime;
      if (a.finished) return -1;
      if (b.finished) return 1;
      return b.driftScore - a.driftScore;
    });

  broadcastRoom(room, {
    type: 'race_results',
    standings,
    room: serializeRoom(room)
  });
}

function removePlayerFromRoom(ws) {
  const code = ws.roomCode;
  const playerId = ws.playerId;
  if (!code || !playerId) return;

  const room = rooms.get(code);
  ws.roomCode = null;
  if (!room) return;

  const idx = room.players.findIndex((p) => p.id === playerId);
  if (idx === -1) return;

  const [leaving] = room.players.splice(idx, 1);
  if (room.players.length === 0) {
    clearRoomTimers(room);
    rooms.delete(code);
    return;
  }

  if (room.hostId === leaving.id) {
    room.hostId = room.players[0].id;
  }

  if (room.state === 'countdown' || room.state === 'racing') {
    clearRoomTimers(room);
    room.state = 'lobby';
    for (const p of room.players) {
      p.ready = false;
      p.finished = false;
      p.finishTime = null;
      p.bestLap = null;
      p.driftScore = 0;
    }
  }

  broadcastRoom(room, {
    type: 'opponent_left',
    name: leaving.name,
    room: serializeRoom(room)
  });
}

function handleMessage(ws, raw) {
  let msg;
  try {
    msg = JSON.parse(raw.toString());
  } catch {
    sendJson(ws, { type: 'error', message: 'Invalid JSON message.' });
    return;
  }
  if (!msg || typeof msg.type !== 'string') return;

  switch (msg.type) {
    case 'create_room': {
      removePlayerFromRoom(ws);
      const code = generateRoomCode();
      const playerId = generatePlayerId();
      const player = {
        id: playerId,
        ws,
        name: sanitizeName(msg.name, 'Player 1'),
        carColor: sanitizeColor(msg.carColor),
        vehicle: typeof msg.vehicle === 'string' ? msg.vehicle.slice(0, 20) : 'f1-ferrari',
        aircraft: typeof msg.aircraft === 'string' ? msg.aircraft.slice(0, 20) : 'f15',
        ready: false,
        finished: false,
        finishTime: null,
        bestLap: null,
        driftScore: 0
      };
      const room = {
        code,
        state: 'lobby',
        hostId: playerId,
        settings: {
          mode: 'f1',
          map: 'monza',
          laps: 3
        },
        players: [player],
        raceSeed: 0,
        raceStartAt: 0,
        resultsTimer: null
      };
      rooms.set(code, room);
      ws.roomCode = code;
      ws.playerId = playerId;

      sendJson(ws, {
        type: 'room_joined',
        playerId,
        slot: 0,
        room: serializeRoom(room)
      });
      break;
    }

    case 'join_room': {
      const code = String(msg.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
      if (!code || code.length !== 4) {
        sendJson(ws, { type: 'error', message: 'Please enter a 4-letter room code.' });
        return;
      }
      const room = rooms.get(code);
      if (!room) {
        sendJson(ws, { type: 'error', message: `Room "${code}" not found.` });
        return;
      }
      if (room.players.length >= MAX_PLAYERS) {
        sendJson(ws, { type: 'error', message: `Room "${code}" is already full.` });
        return;
      }

      removePlayerFromRoom(ws);
      const playerId = generatePlayerId();
      const player = {
        id: playerId,
        ws,
        name: sanitizeName(msg.name, 'Player 2'),
        carColor: sanitizeColor(msg.carColor),
        vehicle: typeof msg.vehicle === 'string' ? msg.vehicle.slice(0, 20) : 'f1-redbull',
        aircraft: typeof msg.aircraft === 'string' ? msg.aircraft.slice(0, 20) : 'f15',
        ready: false,
        finished: false,
        finishTime: null,
        bestLap: null,
        driftScore: 0
      };
      room.players.push(player);
      room.state = 'lobby';
      ws.roomCode = code;
      ws.playerId = playerId;

      sendJson(ws, {
        type: 'room_joined',
        playerId,
        slot: room.players.length - 1,
        room: serializeRoom(room)
      });
      broadcastRoomUpdate(room);
      break;
    }

    case 'leave_room': {
      removePlayerFromRoom(ws);
      sendJson(ws, { type: 'room_left' });
      break;
    }

    case 'update_profile': {
      const room = rooms.get(ws.roomCode);
      if (!room) return;
      const player = room.players.find((p) => p.id === ws.playerId);
      if (!player) return;
      if (msg.name !== undefined) player.name = sanitizeName(msg.name, player.name);
      if (msg.carColor !== undefined) player.carColor = sanitizeColor(msg.carColor);
      if (typeof msg.vehicle === 'string') player.vehicle = msg.vehicle.slice(0, 20);
      if (typeof msg.aircraft === 'string') player.aircraft = msg.aircraft.slice(0, 20);
      broadcastRoomUpdate(room);
      break;
    }

    case 'update_settings': {
      const room = rooms.get(ws.roomCode);
      if (!room || room.hostId !== ws.playerId) return;
      if (room.state !== 'lobby' && room.state !== 'finished') return;

      if (typeof msg.mode === 'string' && VALID_MODES.has(msg.mode)) {
        room.settings.mode = msg.mode;
      }
      if (typeof msg.map === 'string' && MAP_RE.test(msg.map)) {
        room.settings.map = msg.map;
      }
      const laps = Number(msg.laps);
      if (msg.laps !== undefined && Number.isInteger(laps) && laps >= 1 && laps <= 10) {
        room.settings.laps = laps;
      }
      broadcastRoomUpdate(room);
      break;
    }

    case 'set_ready': {
      const room = rooms.get(ws.roomCode);
      if (!room) return;
      const player = room.players.find((p) => p.id === ws.playerId);
      if (!player) return;
      player.ready = Boolean(msg.ready);
      broadcastRoomUpdate(room);

      if (room.players.length === MAX_PLAYERS && room.players.every((p) => p.ready)) {
        startRace(room);
      }
      break;
    }

    case 'start_race': {
      const room = rooms.get(ws.roomCode);
      if (!room || room.hostId !== ws.playerId) return;
      if (room.players.length < MAX_PLAYERS) {
        sendJson(ws, { type: 'error', message: 'Waiting for a second player to join.' });
        return;
      }
      for (const p of room.players) p.ready = true;
      startRace(room);
      break;
    }

    case 'player_state': {
      const room = rooms.get(ws.roomCode);
      if (!room) return;
      broadcastRoom(room, {
        type: 'player_state',
        playerId: ws.playerId,
        state: msg.state
      }, ws.playerId);
      break;
    }

    case 'item_pickup': {
      const room = rooms.get(ws.roomCode);
      if (!room) return;
      broadcastRoom(room, {
        type: 'item_pickup',
        playerId: ws.playerId,
        boxIndex: msg.boxIndex,
        respawnAt: msg.respawnAt
      }, ws.playerId);
      break;
    }

    case 'hazard_drop': {
      const room = rooms.get(ws.roomCode);
      if (!room) return;
      broadcastRoom(room, {
        type: 'hazard_drop',
        playerId: ws.playerId,
        hazard: msg.hazard
      }, ws.playerId);
      break;
    }

    case 'hazard_hit': {
      const room = rooms.get(ws.roomCode);
      if (!room) return;
      broadcastRoom(room, {
        type: 'hazard_hit',
        playerId: ws.playerId,
        hazardId: msg.hazardId
      }, ws.playerId);
      break;
    }

    case 'emoji': {
      const room = rooms.get(ws.roomCode);
      if (!room) return;
      const emoji = typeof msg.emoji === 'string' ? msg.emoji.slice(0, 40) : '';
      if (!emoji) return;
      broadcastRoom(room, {
        type: 'emoji',
        playerId: ws.playerId,
        emoji
      }, ws.playerId);
      break;
    }

    case 'race_finish': {
      const room = rooms.get(ws.roomCode);
      if (!room) return;
      const player = room.players.find((p) => p.id === ws.playerId);
      if (!player || player.finished) return;

      player.finished = true;
      player.finishTime = Math.max(0, Number(msg.finishTime) || 0);
      player.bestLap = msg.bestLap ? Number(msg.bestLap) : null;
      player.driftScore = Math.max(0, Math.round(Number(msg.driftScore) || 0));

      broadcastRoom(room, {
        type: 'player_finished',
        playerId: player.id,
        finishTime: player.finishTime,
        bestLap: player.bestLap,
        driftScore: player.driftScore
      });

      const allFinished = room.players.every((p) => p.finished);
      if (allFinished) {
        finalizeResults(room);
      } else if (!room.resultsTimer) {
        room.resultsTimer = setTimeout(() => {
          finalizeResults(room);
        }, 25000);
      }
      break;
    }

    case 'rematch': {
      const room = rooms.get(ws.roomCode);
      if (!room) return;
      clearRoomTimers(room);
      room.state = 'lobby';
      for (const p of room.players) {
        p.ready = false;
        p.finished = false;
        p.finishTime = null;
        p.bestLap = null;
        p.driftScore = 0;
      }
      broadcastRoom(room, {
        type: 'rematch_lobby',
        room: serializeRoom(room)
      });
      break;
    }

    case 'ping': {
      sendJson(ws, { type: 'pong', t: msg.t });
      break;
    }

    default:
      break;
  }
}

const server = http.createServer((req, res) => {
  const urlPath = (req.url || '/').split('?')[0];
  if (urlPath === '/health') {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, rooms: rooms.size }));
    return;
  }

  const elevMatch = urlPath.match(/^\/tile\/elev\/(\d{1,2})\/(\d+)\/(\d+)\.png$/);
  if (elevMatch) {
    const [, z, x, y] = elevMatch;
    const targetUrl = `https://s3.amazonaws.com/elevation-tiles-prod/terrarium/${z}/${x}/${y}.png`;
    fetch(targetUrl)
      .then(async (r) => {
        if (!r.ok) {
          res.writeHead(404);
          res.end();
          return;
        }
        const buf = Buffer.from(await r.arrayBuffer());
        res.writeHead(200, {
          'Content-Type': 'image/png',
          'Cache-Control': 'public, max-age=86400',
          'Access-Control-Allow-Origin': '*'
        });
        res.end(buf);
      })
      .catch(() => {
        if (!res.headersSent) {
          res.writeHead(502);
          res.end();
        }
      });
    return;
  }

  let relativePath = urlPath === '/' ? '/index.html' : decodeURIComponent(urlPath);
  const safePath = path.normalize(relativePath).replace(/^(\.\.(\/|\\|$))+/, '');
  let filePath = path.join(PUBLIC_DIR, safePath);

  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403);
    res.end('Forbidden');
    return;
  }

  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not Found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';
    const maxAge = (ext === '.glb' || ext === '.wasm' || ext === '.json') ? 3600 : ext === '.html' ? 0 : 60;
    res.writeHead(200, {
      'Content-Type': contentType,
      'Cache-Control': maxAge === 0 ? 'no-cache' : `public, max-age=${maxAge}`
    });
    fs.createReadStream(filePath).pipe(res);
  });
});

const wss = new WebSocketServer({ server });

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => {
    ws.isAlive = true;
  });

  ws.on('message', (data) => {
    handleMessage(ws, data);
  });

  ws.on('close', () => {
    removePlayerFromRoom(ws);
  });

  ws.on('error', () => {
    removePlayerFromRoom(ws);
  });
});

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 25000);

wss.on('close', () => clearInterval(heartbeat));

function getLanAddresses() {
  const results = [];
  const nets = os.networkInterfaces();
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      const isV4 = net.family === 'IPv4' || net.family === 4;
      if (isV4 && !net.internal) {
        results.push(net.address);
      }
    }
  }
  return results;
}

server.listen(PORT, '0.0.0.0', () => {
  console.log('\n🏁 Apex World server is live!');
  console.log(`   Local:   http://localhost:${PORT}`);
  const lans = getLanAddresses();
  for (const ip of lans) {
    console.log(`   LAN:     http://${ip}:${PORT}  (open this on your phone on the same Wi-Fi)`);
  }
  console.log('');
});
