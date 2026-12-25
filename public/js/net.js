(function () {
  'use strict';

  class NetClient {
    constructor(handlers = {}) {
      this.handlers = handlers;
      this.ws = null;
      this.connected = false;
      this.playerId = null;
      this.room = null;
      this.pendingQueue = [];
      this.lastSendAt = 0;
    }

    connect() {
      if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
        return;
      }
      const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
      const url = `${proto}//${location.host}`;
      try {
        this.ws = new WebSocket(url);
      } catch (err) {
        if (this.handlers.onError) this.handlers.onError('Could not connect to multiplayer server.');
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
        let msg;
        try {
          msg = JSON.parse(event.data);
        } catch {
          return;
        }
        this._dispatch(msg);
      });

      this.ws.addEventListener('close', () => {
        this.connected = false;
        if (this.handlers.onClose) this.handlers.onClose();
      });

      this.ws.addEventListener('error', () => {
        if (this.handlers.onError) this.handlers.onError('Connection issue. Make sure the server is running.');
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
        case 'item_pickup':
          if (this.handlers.onItemPickup) this.handlers.onItemPickup(msg);
          break;
        case 'hazard_drop':
          if (this.handlers.onHazardDrop) this.handlers.onHazardDrop(msg);
          break;
        case 'hazard_hit':
          if (this.handlers.onHazardHit) this.handlers.onHazardHit(msg);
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
          if (this.handlers.onError) this.handlers.onError(msg.message || 'Server error.');
          break;
        default:
          break;
      }
    }

    send(payload) {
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

