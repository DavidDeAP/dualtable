'use strict';

const AirHockeyGame = require('../games/airHockey/server');

const GAMES = [
  {
    id: 'airHockey',
    name: 'Air Hockey',
    tagline: 'Duelo neón a 7 puntos',
    description: 'Física a 60 Hz, estelas de plasma y golpes con velocidad real entre ambos móviles.',
    available: true,
    maxPlayers: 2,
    winScore: 7,
    accent: 'cyan',
    createInstance: (room, io) => new AirHockeyGame(room, io),
  },
  {
    id: 'cyberPong',
    name: 'Cyber Pong',
    tagline: 'Próximamente',
    description: 'Palas láser con efectos de giro y potenciadores compartidos en la línea central.',
    available: false,
    maxPlayers: 2,
    accent: 'magenta',
    createInstance: null,
  },
  {
    id: 'neonTanks',
    name: 'Neon Tanks',
    tagline: 'Próximamente',
    description: 'Duelo táctico de tanques con rebotes en muros y proyectiles que cruzan de móvil.',
    available: false,
    maxPlayers: 2,
    accent: 'amber',
    createInstance: null,
  },
];

const GAME_MAP = new Map(GAMES.map((g) => [g.id, g]));

function getPublicGameList() {
  return GAMES.map(({ createInstance, ...meta }) => meta);
}

function getGameDefinition(gameId) {
  return GAME_MAP.get(gameId) || null;
}

function getDefaultGameId() {
  return 'airHockey';
}

module.exports = {
  GAMES,
  getPublicGameList,
  getGameDefinition,
  getDefaultGameId,
};
