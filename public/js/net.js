(function () {
  'use strict';

  const ROOM_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  const BROKERS = [
    'wss://broker.hivemq.com:8884/mqtt',
    'wss://broker.emqx.io:8084/mqtt'
  ];
  const TOPIC_ROOT = 'apexworld/v2/r/';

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

  // ---------- Minimal MQTT 3.1.1 over WebSocket (Zero dependencies, works on every mobile 4G/5G NAT!) ----------
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  function encodeVarInt(n) {
    const out = [];
    do {
      let b = n % 128;
      n = Math.floor(n / 128);
      if (n > 0) b |= 0x80;
      out.push(b);
    } while (n > 0);
    return out;
  }

  function encodeStr(str) {
    const bytes = enc.encode(str);
    const out = new Uint8Array(2 + bytes.length);
    out[0] = (bytes.length >> 8) & 0xff;
    out[1] = bytes.length & 0xff;
    out.set(bytes, 2);
    return out;
  }

  function concatBytes(...arrs) {
    let total = 0;
    for (const a of arrs) total += a.length;
    const out = new Uint8Array(total);
    let off = 0;
    for (const a of arrs) { out.set(a, off); off += a.length; }
    return out;
  }

  function buildPacket(headerByte, body) {
    const rem = encodeVarInt(body.length);
    const out = new Uint8Array(1 + rem.length + body.length);
    out[0] = headerByte;
    out.set(rem, 1);
    out.set(body, 1 + rem.length);
    return out;
  }

  class MiniMqtt {
    constructor(onMessage, onConnect, onDisconnect) {
      this.onMessage = onMessage;
      this.onConnect = onConnect;
      this.onDisconnect = onDisconnect;
      this.ws = null;
      this.ready = false;
      this.closed = false;
      this.brokerIdx = 0;
      this.pktId = 1;
      this.subs = new Set();
      this.outbox = [];
      this.pingTimer = null;
      this.reconTimer = null;
      this.buf = new Uint8Array(0);
    }

    connect() {
      if (this.closed) return;
      if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;

      const url = BROKERS[this.brokerIdx % BROKERS.length];
      let opened = false;
      const ws = new WebSocket(url, ['mqtt']);
      ws.binaryType = 'arraybuffer';
      this.ws = ws;

      const connectTimeout = setTimeout(() => {
        if (!opened && this.ws === ws) {
          this.brokerIdx++;
          try { ws.close(); } catch {}
        }
      }, 6000);

      ws.addEventListener('open', () => {
        const cid = 'aw_' + genId();
        const vh = new Uint8Array([0, 4, 77, 81, 84, 84, 4, 2, 0, 45]); // MQTT 3.1.1, clean session, 45s keepalive
        const pl = encodeStr(cid);
        ws.send(buildPacket(0x10, concatBytes(vh, pl)));
      });

      ws.addEventListener('message', (ev) => {
        const chunk = new Uint8Array(ev.data);
        this.buf = concatBytes(this.buf, chunk);
        this._parseBuffer(() => {
          opened = true;
          clearTimeout(connectTimeout);
        });
      });

      const handleDrop = () => {
        clearTimeout(connectTimeout);
        clearInterval(this.pingTimer);
        this.pingTimer = null;
        if (this.ws !== ws) return;
        const wasReady = this.ready;
        this.ready = false;
        this.ws = null;
        this.buf = new Uint8Array(0);
        if (wasReady && this.onDisconnect) this.onDisconnect();
        if (!this.closed) {
          if (!opened) this.brokerIdx++;
          clearTimeout(this.reconTimer);
          this.reconTimer = setTimeout(() => this.connect(), opened ? 1200 : 500);
        }
      };

      ws.addEventListener('close', handleDrop);
      ws.addEventListener('error', () => { try { ws.close(); } catch {} });
    }

    _parseBuffer(onConnack) {
      while (this.buf.length >= 2) {
        const type = this.buf[0] >> 4;
        const flags = this.buf[0] & 0x0f;
        let mult = 1, remLen = 0, idx = 1, done = false;
        while (idx < this.buf.length) {
          const b = this.buf[idx++];
          remLen += (b & 0x7f) * mult;
          if ((b & 0x80) === 0) { done = true; break; }
          mult *= 128;
        }
        if (!done || this.buf.length < idx + remLen) break;

        const body = this.buf.slice(idx, idx + remLen);
        this.buf = this.buf.slice(idx + remLen);

        if (type === 2 && body.length >= 2 && body[1] === 0) {
          // CONNACK OK
          onConnack();
          this.ready = true;
          clearInterval(this.pingTimer);
          this.pingTimer = setInterval(() => {
            if (this.ws && this.ws.readyState === WebSocket.OPEN) {
              this.ws.send(new Uint8Array([0xc0, 0x00])); // PINGREQ
            }
          }, 22000);
          for (const t of this.subs) this._sendSub(t);
          while (this.outbox.length > 0) {
            const { topic, payload, retain } = this.outbox.shift();
            this._sendPub(topic, payload, retain);
          }
          if (this.onConnect) this.onConnect();
        } else if (type === 3) {
          // PUBLISH
          const tLen = (body[0] << 8) | body[1];
          const topic = dec.decode(body.slice(2, 2 + tLen));
          const qos = (flags >> 1) & 0x03;
          const pOff = 2 + tLen + (qos > 0 ? 2 : 0);
          const payloadStr = dec.decode(body.slice(pOff));
          const retained = (flags & 0x01) === 1;
          if (this.onMessage) this.onMessage(topic, payloadStr, retained);
        }
      }
    }

    _sendSub(topic) {
      if (!this.ready || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      const pid = this.pktId = (this.pktId % 65530) + 1;
      const body = concatBytes(new Uint8Array([pid >> 8, pid & 0xff]), encodeStr(topic), new Uint8Array([0]));
      this.ws.send(buildPacket(0x82, body));
    }

    _sendPub(topic, payloadStr, retain = false) {
      if (!this.ready || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
      const body = concatBytes(encodeStr(topic), enc.encode(payloadStr));
      this.ws.send(buildPacket(retain ? 0x31 : 0x30, body));
    }

    subscribe(topic) {
      this.subs.add(topic);
      if (this.ready) this._sendSub(topic);
      else this.connect();
    }

    publish(topic, obj, retain = false) {
      const payload = typeof obj === 'string' ? obj : JSON.stringify(obj);
      if (this.ready) {
        this._sendPub(topic, payload, retain);
      } else {
        if (this.outbox.length > 40) this.outbox.shift();
        this.outbox.push({ topic, payload, retain });
        this.connect();
      }
    }

    ensureConnected() {
      if (!this.closed && (!this.ws || this.ws.readyState !== WebSocket.OPEN)) {
        this.connect();
      }
    }

    close() {
      this.closed = true;
      clearInterval(this.pingTimer);
      clearTimeout(this.reconTimer);
      this.ready = false;
      this.subs.clear();
      this.outbox.length = 0;
      if (this.ws) { try { this.ws.close(); } catch {} this.ws = null; }
    }
  }

  // ---------- Hybrid NetClient (Local Node WS on localhost/LAN + Global WSS MQTT Relay on Vercel/Internet) ----------
  class NetClient {
    constructor(handlers = {}) {
      this.handlers = handlers;
      this.ws = null;
      this.connected = false;
      this.playerId = null;
      this.room = null;
      this.pendingQueue = [];
      this.lastSendAt = 0;

      const params = new URLSearchParams(location.search);
      const forceRelay = params.get('relay') === '1' || params.get('p2p') === '1';
      this.useRelay = forceRelay || !isLocalHost();

      // Relay room state
      this.mqtt = null;
      this.roomCode = null;
      this.isHost = false;
      this.joinRetryTimer = null;
      this.joinTimeoutTimer = null;
      this.resultsTimer = null;
      this.hostBeatTimer = null;
      this.guestSeenAt = 0;

      // Survive mobile backgrounding (e.g. switching to WhatsApp to paste invite link!)
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && this.mqtt) {
          this.mqtt.ensureConnected();
        }
      });
      window.addEventListener('online', () => {
        if (this.mqtt) this.mqtt.ensureConnected();
      });
    }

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

    // ---------- Local WebSocket mode ----------
    connect() {
      if (this.useRelay) return;
      if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) return;

      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const url = `${proto}//${location.host}`;
      try {
        this.ws = new WebSocket(url);
      } catch {
        this._switchToRelay();
        return;
      }

      this.ws.addEventListener('open', () => {
        this.connected = true;
        while (this.pendingQueue.length > 0) this.ws.send(JSON.stringify(this.pendingQueue.shift()));
        if (this.handlers.onOpen) this.handlers.onOpen();
      });

      this.ws.addEventListener('message', (event) => {
        try { this._dispatch(JSON.parse(event.data)); } catch {}
      });

      this.ws.addEventListener('close', () => {
        this.connected = false;
        if (this.handlers.onClose) this.handlers.onClose();
      });

      this.ws.addEventListener('error', () => {
        if (!this.connected) this._switchToRelay();
        else if (this.handlers.onError) this.handlers.onError('Connection issue.');
      });
    }

    _switchToRelay() {
      this.useRelay = true;
      const queued = this.pendingQueue.splice(0);
      for (const p of queued) this._sendRelay(p);
    }

    // ---------- Global WSS MQTT Relay mode ----------
    _cleanupRelay(clearRetained = false) {
      clearInterval(this.joinRetryTimer); this.joinRetryTimer = null;
      clearTimeout(this.joinTimeoutTimer); this.joinTimeoutTimer = null;
      clearTimeout(this.resultsTimer); this.resultsTimer = null;
      clearInterval(this.hostBeatTimer); this.hostBeatTimer = null;

      if (clearRetained && this.mqtt && this.isHost && this.roomCode) {
        this.mqtt.publish(TOPIC_ROOT + this.roomCode + '/meta', '', true);
      }
      if (this.mqtt) { this.mqtt.close(); this.mqtt = null; }
      this.isHost = false;
      this.roomCode = null;
    }

    _cloneRoom() {
      return JSON.parse(JSON.stringify(this.room));
    }

    _relayCreateRoom(msg) {
      this._cleanupRelay(true);
      const code = genCode();
      const playerId = genId();
      this.roomCode = code;
      this.playerId = playerId;
      this.isHost = true;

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

      const base = TOPIC_ROOT + code;
      const mqtt = new MiniMqtt(
        (topic, raw, retained) => {
          if (retained || !raw) return;
          let data;
          try { data = JSON.parse(raw); } catch { return; }
          if (!data || data._from === this.playerId) return;
          if (topic === base + '/guest') this._hostHandleGuest(data);
          else if (topic === base + '/st') {
            if (data.playerId && data.playerId !== this.playerId) {
              this._dispatch({ type: 'player_state', playerId: data.playerId, state: data.state });
            }
          }
        },
        () => {
          // Publish retained room marker so guests never get false "not found" while host briefly switches to WhatsApp!
          mqtt.publish(base + '/meta', { code, hostId: playerId, ts: Date.now() }, true);
          if (this.room && this.room.players.length === 2) {
            mqtt.publish(base + '/host', { _from: this.playerId, type: 'room_update', room: this._cloneRoom() });
          }
        }
      );

      this.mqtt = mqtt;
      mqtt.subscribe(base + '/guest');
      mqtt.subscribe(base + '/st');
      mqtt.connect();

      // Keep retained room marker fresh every 20s
      this.hostBeatTimer = setInterval(() => {
        if (this.mqtt && this.room) {
          this.mqtt.publish(base + '/meta', { code, hostId: playerId, ts: Date.now() }, true);
        }
      }, 20000);

      // Immediately show lobby so user can copy invite link without waiting!
      this._dispatch({ type: 'room_joined', playerId, slot: 0, room: this._cloneRoom() });
    }

    _relayJoinRoom(msg) {
      const code = String(msg.code || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
      if (code.length !== 4) {
        this._dispatch({ type: 'error', message: 'Enter a 4-letter room code.' });
        return;
      }
      this._cleanupRelay(false);
      const playerId = genId();
      this.roomCode = code;
      this.playerId = playerId;
      this.isHost = false;

      const base = TOPIC_ROOT + code;
      const joinPayload = {
        _from: playerId,
        type: 'join_room',
        playerId,
        name: String(msg.name || 'Player 2').slice(0, 14),
        carColor: msg.carColor || '#22d3ee',
        vehicle: msg.vehicle || 'f1-redbull',
        aircraft: msg.aircraft || 'f15'
      };

      let joined = false;
      let metaSeen = false;

      const mqtt = new MiniMqtt(
        (topic, raw) => {
          if (!raw) return;
          let data;
          try { data = JSON.parse(raw); } catch { return; }
          if (!data || data._from === this.playerId) return;

          if (topic === base + '/meta') {
            if (data.code === code && Date.now() - (data.ts || 0) < 15 * 60 * 1000) {
              metaSeen = true;
            }
            return;
          }
          if (topic === base + '/st') {
            if (data.playerId && data.playerId !== this.playerId) {
              this._dispatch({ type: 'player_state', playerId: data.playerId, state: data.state });
            }
            return;
          }
          if (topic === base + '/host') {
            if (data.to && data.to !== this.playerId) return;
            if (data.type === 'room_joined' || data.type === 'error') {
              joined = true;
              clearInterval(this.joinRetryTimer); this.joinRetryTimer = null;
              clearTimeout(this.joinTimeoutTimer); this.joinTimeoutTimer = null;
            }
            if (data.type === 'host_closed') {
              this._cleanupRelay(false);
              this._dispatch({ type: 'error', message: 'Host left the room.' });
              this._dispatch({ type: 'room_left' });
              return;
            }
            this._dispatch(data);
          }
        },
        () => {
          if (!joined) mqtt.publish(base + '/guest', joinPayload);
        }
      );

      this.mqtt = mqtt;
      mqtt.subscribe(base + '/meta');
      mqtt.subscribe(base + '/host');
      mqtt.subscribe(base + '/st');
      mqtt.connect();

      // Re-send join request every 1.2s so even if host is switching back from WhatsApp, connection succeeds instantly!
      this.joinRetryTimer = setInterval(() => {
        if (!joined && this.mqtt) this.mqtt.publish(base + '/guest', joinPayload);
      }, 1200);

      // Generous 18s timeout (and smart message if host tab is sleeping!)
      this.joinTimeoutTimer = setTimeout(() => {
        if (!joined) {
          this._cleanupRelay(false);
          this._dispatch({
            type: 'error',
            message: metaSeen
              ? `Room "${code}" found — ask host to return to the game tab & try Join again!`
              : `Room "${code}" not found. Check the 4-letter code.`
          });
        }
      }, 18000);
    }

    _hostBroadcast(payload) {
      if (this.mqtt && this.roomCode) {
        this.mqtt.publish(TOPIC_ROOT + this.roomCode + '/host', { _from: this.playerId, ...payload });
      }
      this._dispatch(payload);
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

    _hostHandleGuest(msg) {
      if (!msg || !this.room) return;
      const base = TOPIC_ROOT + this.roomCode;
      if (msg.type === 'join_room') {
        const existing = this.room.players[1];
        if (existing && existing.id !== msg.playerId) {
          this.mqtt.publish(base + '/host', { _from: this.playerId, to: msg.playerId, type: 'error', message: `Room "${this.roomCode}" is already full.` });
          return;
        }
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
        this.mqtt.publish(base + '/host', { _from: this.playerId, to: guest.id, type: 'room_joined', playerId: guest.id, slot: 1, room: snap });
        this._dispatch({ type: 'room_update', room: snap });
        return;
      }
      if (msg.type === 'leave_room') {
        if (this.room.players[1] && this.room.players[1].id === msg._from) {
          const leaving = this.room.players.splice(1, 1)[0];
          clearTimeout(this.resultsTimer);
          this.room.state = 'lobby';
          this.room.players[0].ready = false;
          this._dispatch({ type: 'opponent_left', name: leaving.name, room: this._cloneRoom() });
        }
        return;
      }
      if (msg.type === 'emoji') {
        this._dispatch({ type: 'emoji', playerId: msg._from, emoji: msg.emoji });
        return;
      }
      this._hostApplyPlayerAction(msg._from, msg);
    }

    _sendRelay(payload) {
      if (payload.type === 'create_room') { this._relayCreateRoom(payload); return; }
      if (payload.type === 'join_room') { this._relayJoinRoom(payload); return; }
      if (payload.type === 'leave_room') {
        if (this.mqtt && this.roomCode) {
          const base = TOPIC_ROOT + this.roomCode;
          if (this.isHost) this.mqtt.publish(base + '/host', { _from: this.playerId, type: 'host_closed' });
          else this.mqtt.publish(base + '/guest', { _from: this.playerId, type: 'leave_room' });
        }
        this._cleanupRelay(true);
        this._dispatch({ type: 'room_left' });
        return;
      }

      if (!this.mqtt || !this.roomCode) return;
      const base = TOPIC_ROOT + this.roomCode;

      if (payload.type === 'player_state') {
        this.mqtt.publish(base + '/st', { _from: this.playerId, playerId: this.playerId, state: payload.state });
        return;
      }

      if (this.isHost) {
        if (payload.type === 'emoji') {
          this.mqtt.publish(base + '/host', { _from: this.playerId, type: 'emoji', playerId: this.playerId, emoji: payload.emoji });
        } else {
          this._hostApplyPlayerAction(this.playerId, payload);
        }
      } else {
        this.mqtt.publish(base + '/guest', { _from: this.playerId, ...payload });
      }
    }

    send(payload) {
      if (this.useRelay) {
        this._sendRelay(payload);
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
