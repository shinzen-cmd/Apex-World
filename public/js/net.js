(function () {
  'use strict';

  const ROOM_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const PEER_PREFIX = 'apexworld26-';
  const ICE_SERVERS = [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun.cloudflare.com:3478' }
  ];

  function genCode() {
    let s = '';
    for (let i = 0; i < 4; i++) s += ROOM_CHARS[Math.floor(Math.random() * ROOM_CHARS.length)];
    return s;
  }

  function genId() {
    return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
  }

  function isLocalHost() {
    const h = location.hostname;
    return (
      h === 'localhost' ||
      h === '127.0.0.1' ||
      /^192\.168\./.test(h) ||
      /^10\./.test(h) ||
      /^172\.(1[6-9]|2\d|3[0-1])\./.test(h)
    );
  }

  // Hybrid NetClient:
  // - On localhost / LAN (with node server.js): uses WebSocket directly.
  // - On Vercel / static HTTPS hosts (or when WS unavailable): uses PeerJS WebRTC DataChannel P2P!
  class NetClient {
    constructor(handlers = {}) {
      this.handlers = handlers;
      this.ws = null;
      this.connected = false;
      this.playerId = null;
      this.room = null;
      this.pendingQueue = [];
      this.lastSendAt = 0;

      // Auto-select P2P on Vercel / public static hosting (force with ?p2p=1 for testing)
      const forceP2P = new URLSearchParams(location.search).get('p2p') === '1';
      this.useP2P = forceP2P || !isLocalHost();

      // P2P state
      this.peer = null;
      this.conn = null;
      this.isHost = false;
      this.resultsTimer = null;
    }

    // ---------- Dispatch to app ----------
    _dispatch(msg) {
      switch (msg.type) {
        case 'room_joined':
          this.playerId = msg.playerId;
          this.room = msg.room;
          if (this.handlers.onRoomJoined) this.handlers.onRoomJoined(msg);
          break;
        case 'room_update':
          this.room = msg.room;
          if (this.handlers.onRoomUpdate) this.handlers.onRoomUpdate(msg.room);
          break;
        case 'room_left':
          this.room = null;
          if (this.handlers.onRoomLeft) this.handlers.onRoomLeft();
          break;
        case 'opponent_left':
          this.room = msg.room;
          if (this.handlers.onOpponentLeft) this.handlers.onOpponentLeft(msg);
          break;
        case 'race_countdown':
          this.room = msg.room;
          if (this.handlers.onRaceCountdown) this.handlers.onRaceCountdown(msg);
          break;
        case 'player_state':
          if (this.handlers.onPlayerState) this.handlers.onPlayerState(msg);
          break;
        case 'emoji':
          if (this.handlers.onEmoji) this.handlers.onEmoji(msg);
          break;
        case 'player_finished':
          if (this.handlers.onPlayerFinished) this.handlers.onPlayerFinished(msg);
          break;
        case 'race_results':
          this.room = msg.room;
          if (this.handlers.onRaceResults) this.handlers.onRaceResults(msg);
          break;
        case 'rematch_lobby':
          this.room = msg.room;
          if (this.handlers.onRematchLobby) this.handlers.onRematchLobby(msg.room);
          break;
        case 'error':
          if (this.handlers.onError) this.handlers.onError(msg.message || 'Multiplayer error.');
          break;
        default:
          break;
      }
    }

    // ---------- WebSocket Mode (localhost / Node server) ----------
    connect() {
      if (this.useP2P) return;
      if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
        return;
      }
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const url = `${proto}//${location.host}`;
      try {
        this.ws = new WebSocket(url);
      } catch {
        this._fallbackToP2P();
        return;
      }

      this.ws.addEventListener('open', () => {
        this.connected = true;
        while (this.pendingQueue.length > 0) {
          this.ws.send(JSON.stringify(this.pendingQueue.shift()));
        }
        if (this.handlers.onOpen) this.handlers.onOpen();
      });

      this.ws.addEventListener('message', (event) => {
        try {
          this._dispatch(JSON.parse(event.data));
        } catch {}
      });

      this.ws.addEventListener('close', () => {
        this.connected = false;
        if (this.handlers.onClose) this.handlers.onClose();
      });

      this.ws.addEventListener('error', () => {
        if (!this.connected && typeof window.Peer === 'function') {
          this._fallbackToP2P();
        } else if (this.handlers.onError) {
          this.handlers.onError('Connection issue. Make sure the server is running.');
        }
      });
    }

    _fallbackToP2P() {
      this.useP2P = true;
      const queued = this.pendingQueue.splice(0);
      for (const payload of queued) this._sendP2P(payload);
    }

    // ---------- PeerJS WebRTC P2P Mode (Vercel / Static Hosting) ----------
    _cleanupP2P() {
      clearTimeout(this.resultsTimer);
      this.resultsTimer = null;
      if (this.conn) {
        try { this.conn.close(); } catch {}
        this.conn = null;
      }
      if (this.peer) {
        try { this.peer.destroy(); } catch {}
        this.peer = null;
      }
      this.isHost = false;
    }

    _p2pCreateRoom(msg) {
      if (typeof window.Peer !== 'function') {
        this._dispatch({ type: 'error', message: 'PeerJS failed to load.' });
        return;
      }
      this._cleanupP2P();

      const code = genCode();
      const playerId = genId();
      const peerId = PEER_PREFIX + code;

      const peer = new window.Peer(peerId, {
        debug: 0,
        config: { iceServers: ICE_SERVERS }
      });
      this.peer = peer;
      this.isHost = true;
      this.playerId = playerId;

      peer.on('open', () => {
        this.room = {
          code,
          state: 'lobby',
          hostId: playerId,
          settings: { mode: 'f1', map: 'monza', laps: 3 },
          players: [{
            id: playerId,
            slot: 0,
            name: String(msg.name || 'Player 1').slice(0, 14),
            carColor: msg.carColor || '#e10600',
            vehicle: msg.vehicle || 'f1-ferrari',
            aircraft: msg.aircraft || 'f15',
            ready: false,
            isHost: true,
            finished: false,
            finishTime: null,
            bestLap: null,
            driftScore: 0
          }]
        };
        this._dispatch({ type: 'room_joined', playerId, slot: 0, room: this._cloneRoom() });
      });

      peer.on('connection', (conn) => {
        if (this.conn && this.conn.open) {
          conn.on('open', () => {
            conn.send({ type: 'error', message: `Room "${code}" is already full.` });
            setTimeout(() => conn.close(), 200);
          });
          return;
        }
        this.conn = conn;
        conn.on('data', (data) => this._hostHandleGuest(data, conn));
        conn.on('close', () => {
          if (this.conn !== conn) return;
          this.conn = null;
          this._hostHandleGuestLeft();
        });
        conn.on('error', () => {
          if (this.conn !== conn) return;
          this.conn = null;
          this._hostHandleGuestLeft();
        });
      });

      peer.on('error', (err) => {
        if (err && err.type === 'unavailable-id') {
          this._p2pCreateRoom(msg); // retry with a new 4-char code
          return;
        }
        this._dispatch({ type: 'error', message: 'Could not open online room. Check internet connection.' });
      });
    }

    _p2pJoinRoom(msg) {
      if (typeof window.Peer !== 'function') {
        this._dispatch({ type: 'error', message: 'PeerJS failed to load.' });
        return;
      }
      const code = String(msg.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
      if (code.length !== 4) {
        this._dispatch({ type: 'error', message: 'Enter a 4-letter room code.' });
        return;
      }
      this._cleanupP2P();

      const playerId = genId();
      const peer = new window.Peer(undefined, {
        debug: 0,
        config: { iceServers: ICE_SERVERS }
      });
      this.peer = peer;
      this.isHost = false;
      this.playerId = playerId;

      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this._cleanupP2P();
          this._dispatch({ type: 'error', message: `Room "${code}" not found or host offline.` });
        }
      }, 10000);

      peer.on('open', () => {
        const conn = peer.connect(PEER_PREFIX + code, { reliable: true });
        this.conn = conn;
        conn.on('open', () => {
          conn.send({
            type: 'join_room',
            playerId,
            name: String(msg.name || 'Player 2').slice(0, 14),
            carColor: msg.carColor || '#22d3ee',
            vehicle: msg.vehicle || 'f1-redbull',
            aircraft: msg.aircraft || 'f15'
          });
        });
        conn.on('data', (data) => {
          if (!settled && (data.type === 'room_joined' || data.type === 'error')) {
            settled = true;
            clearTimeout(timer);
          }
          this._dispatch(data);
        });
        conn.on('close', () => {
          clearTimeout(timer);
          if (this.room) {
            this.room = null;
            this._dispatch({ type: 'error', message: 'Host closed the room.' });
            this._dispatch({ type: 'room_left' });
          }
        });
      });

      peer.on('error', (err) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          const notFound = err && err.type === 'peer-unavailable';
          this._dispatch({ type: 'error', message: notFound ? `Room "${code}" not found.` : 'Connection failed. Try again.' });
        }
      });
    }

    _cloneRoom() {
      return JSON.parse(JSON.stringify(this.room));
    }

    _hostBroadcast(payload) {
      if (this.conn && this.conn.open) this.conn.send(payload);
      this._dispatch(payload);
    }

    _hostHandleGuestLeft() {
      if (!this.room || this.room.players.length < 2) return;
      const leaving = this.room.players.splice(1, 1)[0];
      clearTimeout(this.resultsTimer);
      this.room.state = 'lobby';
      this.room.players[0].ready = false;
      this.room.players[0].finished = false;
      this.room.players[0].finishTime = null;
      this._dispatch({ type: 'opponent_left', name: leaving.name, room: this._cloneRoom() });
    }

    _hostStartRace() {
      if (!this.room || this.room.players.length < 2) return;
      clearTimeout(this.resultsTimer);
      this.room.state = 'countdown';
      const seed = Math.floor(Math.random() * 1_000_000);
      const startAt = Date.now() + 3400;
      for (const p of this.room.players) {
        p.finished = false; p.finishTime = null; p.bestLap = null; p.driftScore = 0;
      }
      this._hostBroadcast({
        type: 'race_countdown',
        startAt,
        seed,
        settings: { ...this.room.settings },
        room: this._cloneRoom()
      });
    }

    _hostFinalizeResults() {
      if (!this.room || this.room.state === 'finished') return;
      clearTimeout(this.resultsTimer);
      this.room.state = 'finished';
      const standings = this.room.players
        .map((p) => ({
          id: p.id, name: p.name, carColor: p.carColor,
          finished: p.finished, finishTime: p.finishTime, bestLap: p.bestLap, driftScore: p.driftScore
        }))
        .sort((a, b) => {
          if (a.finished && b.finished) return a.finishTime - b.finishTime;
          if (a.finished) return -1;
          if (b.finished) return 1;
          return 0;
        });
      this._hostBroadcast({ type: 'race_results', standings, room: this._cloneRoom() });
    }

    _hostApplyPlayerAction(senderId, msg) {
      if (!this.room) return;
      const player = this.room.players.find((p) => p.id === senderId);
      if (!player) return;

      switch (msg.type) {
        case 'update_profile':
          if (msg.name !== undefined) player.name = String(msg.name).slice(0, 14) || player.name;
          if (msg.carColor !== undefined) player.carColor = msg.carColor;
          if (msg.vehicle !== undefined) player.vehicle = msg.vehicle;
          if (msg.aircraft !== undefined) player.aircraft = msg.aircraft;
          this._hostBroadcast({ type: 'room_update', room: this._cloneRoom() });
          break;
        case 'update_settings':
          if (senderId !== this.room.hostId) return;
          if (msg.mode) this.room.settings.mode = msg.mode;
          if (msg.map) this.room.settings.map = msg.map;
          if (msg.laps !== undefined) this.room.settings.laps = Number(msg.laps);
          this._hostBroadcast({ type: 'room_update', room: this._cloneRoom() });
          break;
        case 'set_ready':
          player.ready = Boolean(msg.ready);
          this._hostBroadcast({ type: 'room_update', room: this._cloneRoom() });
          if (this.room.players.length === 2 && this.room.players.every((p) => p.ready)) {
            this._hostStartRace();
          }
          break;
        case 'start_race':
          if (senderId !== this.room.hostId || this.room.players.length < 2) return;
          for (const p of this.room.players) p.ready = true;
          this._hostStartRace();
          break;
        case 'race_finish':
          if (player.finished) return;
          player.finished = true;
          player.finishTime = Math.max(0, Number(msg.finishTime) || 0);
          player.bestLap = msg.bestLap ? Number(msg.bestLap) : null;
          this._hostBroadcast({
            type: 'player_finished',
            playerId: player.id,
            finishTime: player.finishTime,
            bestLap: player.bestLap
          });
          if (this.room.players.every((p) => p.finished)) {
            this._hostFinalizeResults();
          } else if (!this.resultsTimer) {
            this.resultsTimer = setTimeout(() => this._hostFinalizeResults(), 25000);
          }
          break;
        case 'rematch':
          clearTimeout(this.resultsTimer);
          this.room.state = 'lobby';
          for (const p of this.room.players) {
            p.ready = false; p.finished = false; p.finishTime = null; p.bestLap = null;
          }
          this._hostBroadcast({ type: 'rematch_lobby', room: this._cloneRoom() });
          break;
        default:
          break;
      }
    }

    _hostHandleGuest(msg, conn) {
      if (!msg || !this.room) return;
      if (msg.type === 'join_room') {
        const guest = {
          id: msg.playerId,
          slot: 1,
          name: String(msg.name || 'Player 2').slice(0, 14),
          carColor: msg.carColor || '#22d3ee',
          vehicle: msg.vehicle || 'f1-redbull',
          aircraft: msg.aircraft || 'f15',
          ready: false,
          isHost: false,
          finished: false,
          finishTime: null,
          bestLap: null,
          driftScore: 0
        };
        this.room.players = [this.room.players[0], guest];
        this.room.state = 'lobby';
        const snap = this._cloneRoom();
        conn.send({ type: 'room_joined', playerId: guest.id, slot: 1, room: snap });
        this._dispatch({ type: 'room_update', room: snap });
        return;
      }
      if (msg.type === 'player_state') {
        const guestId = this.room.players[1]?.id;
        if (guestId) this._dispatch({ type: 'player_state', playerId: guestId, state: msg.state });
        return;
      }
      if (msg.type === 'emoji') {
        const guestId = this.room.players[1]?.id;
        if (guestId) this._dispatch({ type: 'emoji', playerId: guestId, emoji: msg.emoji });
        return;
      }
      if (msg.type === 'leave_room') {
        conn.close();
        return;
      }
      const guestId = this.room.players[1]?.id;
      if (guestId) this._hostApplyPlayerAction(guestId, msg);
    }

    _sendP2P(payload) {
      if (payload.type === 'create_room') { this._p2pCreateRoom(payload); return; }
      if (payload.type === 'join_room') { this._p2pJoinRoom(payload); return; }
      if (payload.type === 'leave_room') {
        if (!this.isHost && this.conn && this.conn.open) this.conn.send({ type: 'leave_room' });
        this._cleanupP2P();
        this._dispatch({ type: 'room_left' });
        return;
      }

      if (this.isHost) {
        if (payload.type === 'player_state') {
          if (this.conn && this.conn.open) this.conn.send({ type: 'player_state', playerId: this.playerId, state: payload.state });
        } else if (payload.type === 'emoji') {
          if (this.conn && this.conn.open) this.conn.send({ type: 'emoji', playerId: this.playerId, emoji: payload.emoji });
        } else {
          this._hostApplyPlayerAction(this.playerId, payload);
        }
      } else if (this.conn && this.conn.open) {
        this.conn.send(payload);
      }
    }

    // ---------- Public API ----------
    send(payload) {
      if (this.useP2P) {
        this._sendP2P(payload);
        return;
      }
      if (!this.ws || this.ws.readyState === WebSocket.CLOSED || this.ws.readyState === WebSocket.CLOSING) {
        this.connect();
        this.pendingQueue.push(payload);
        return;
      }
      if (this.ws.readyState === WebSocket.CONNECTING) {
        this.pendingQueue.push(payload);
        return;
      }
      this.ws.send(JSON.stringify(payload));
    }

    sendPlayerState(state) {
      const now = performance.now();
      if (now - this.lastSendAt < 45) return;
      this.lastSendAt = now;
      this.send({ type: 'player_state', state });
    }
  }

  window.NetClient = NetClient;
})();
