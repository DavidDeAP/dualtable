/**
 * DualTable v2 - Relative Socket.io Client Wrapper
 * Always connects using io() with no hardcoded host or port.
 */

export function createSocketClient() {
  if (typeof window.io !== 'function') {
    throw new Error('Socket.io client library not loaded.');
  }

  const socket = window.io({
    transports: ['websocket', 'polling'],
    reconnectionAttempts: 8,
    reconnectionDelay: 600,
  });

  return {
    raw: socket,

    on(event, handler) {
      socket.on(event, handler);
      return () => socket.off(event, handler);
    },

    emit(event, payload) {
      socket.emit(event, payload);
    },

    emitAck(event, payload) {
      return new Promise((resolve) => {
        socket.emit(event, payload, (response) => {
          resolve(response);
        });
      });
    },

    createRoom(gameId) {
      return this.emitAck('room:create', { gameId });
    },

    joinRoom(code) {
      return this.emitAck('room:join', { code });
    },

    leaveRoom() {
      socket.emit('room:leave');
    },

    selectGame(gameId) {
      return this.emitAck('room:selectGame', { gameId });
    },

    updateSettings(partial) {
      return this.emitAck('room:updateSettings', partial);
    },

    setCalibrationReady(ready) {
      socket.emit('calibration:ready', { ready });
    },

    sendGameInput(payload) {
      socket.emit('game:input', payload);
    },

    requestRematch() {
      socket.emit('game:rematch');
    },

    backToCalibration() {
      socket.emit('room:backToCalibration');
    },
  };
}
