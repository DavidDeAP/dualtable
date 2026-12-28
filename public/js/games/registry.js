/**
 * DualTable - Modular Client Game Registry
 * Add future minigames here and place their client module under /public/games/<gameId>/client.js
 */

const CLIENT_LOADERS = {
  airHockey: () => import('/games/airHockey/client.js'),
};

export async function loadGameModule(gameId) {
  const loader = CLIENT_LOADERS[gameId];
  if (!loader) {
    throw new Error(`No client module registered for game "${gameId}"`);
  }
  const mod = await loader();
  return mod.default || mod;
}

export function isGameSupportedOnClient(gameId) {
  return Boolean(CLIENT_LOADERS[gameId]);
}
