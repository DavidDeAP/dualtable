/**
 * DualTable - Normalized Dual-Phone Coordinate System
 *
 * Full board normalized coordinates:
 *   X in [0, 1] -> table width
 *   Y in [0, 2] -> combined length of both phones (Y = 1 is the top-edge seam)
 *
 * Physical layout:
 *   - Player 1 (Host, bottom phone, upright):
 *       Renders global Y in [1, 2] (top seam = 1, bottom goal = 2)
 *       localX = globalX
 *       localY = globalY - 1
 *
 *   - Player 2 (Guest, top phone, physically rotated 180°):
 *       Renders global Y in [0, 1] (top seam = 1, bottom goal = 0)
 *       localX = 1 - globalX
 *       localY = 1 - globalY
 */

export function globalToLocal(playerNum, gx, gy) {
  if (playerNum === 2) {
    return {
      x: 1 - gx,
      y: 1 - gy,
    };
  }
  return {
    x: gx,
    y: gy - 1,
  };
}

export function localToGlobal(playerNum, lx, ly) {
  if (playerNum === 2) {
    return {
      x: 1 - lx,
      y: 1 - ly,
    };
  }
  return {
    x: lx,
    y: ly + 1,
  };
}

export function globalVecToLocal(playerNum, vx, vy) {
  if (playerNum === 2) {
    return { vx: -vx, vy: -vy };
  }
  return { vx, vy };
}

export function clampLocalHalf(lx, ly, radius = 0.088, aspect = 1.6) {
  const ry = radius / aspect;
  return {
    x: Math.max(radius, Math.min(1 - radius, lx)),
    y: Math.max(ry, Math.min(1 - ry, ly)),
  };
}

/**
 * Anchors the playable half-board flush against the TOP edge of the viewport
 * (offsetY = 0) so both phones' seams physically meet edge-to-edge while
 * maintaining an exact isotropic aspect ratio (circles remain circular).
 */
export function computeBoardLayout(viewportW, viewportH, aspect = 1.6) {
  const safeW = Math.max(100, viewportW);
  const safeH = Math.max(100, viewportH);
  const boardW = Math.min(safeW, safeH / aspect);
  const boardH = boardW * aspect;
  const offsetX = (safeW - boardW) / 2;
  const offsetY = 0;

  return {
    viewportW: safeW,
    viewportH: safeH,
    boardW,
    boardH,
    offsetX,
    offsetY,
    aspect,
    bottomApron: Math.max(0, safeH - boardH),
  };
}

export function localToCanvas(lx, ly, layout) {
  return {
    px: layout.offsetX + lx * layout.boardW,
    py: layout.offsetY + ly * layout.boardH,
  };
}

export function canvasToLocal(px, py, layout) {
  return {
    lx: (px - layout.offsetX) / layout.boardW,
    ly: (py - layout.offsetY) / layout.boardH,
  };
}
