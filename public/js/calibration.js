/**
 * DualTable v2 - Precision Top-Edge Seam Calibration Guide
 * Inspired by modern hardware calibration interfaces (crisp ruler ticks,
 * mirrored edge indicators, fluid sync pulse along the seam).
 */

import { globalToLocal, computeBoardLayout } from './coordinates.js';

const P1_ACCENT = '#22D3EE'; // Ice Cyan
const P2_ACCENT = '#FF4F5E'; // Signal Coral
const MINT = '#2DD4A0';

export class CalibrationGuide {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.playerNum = 1;
    this.rafId = null;
    this.active = false;
    this.startTime = 0;
    this.readyPlayers = new Set();
    this._onResize = () => this.resize();
  }

  start(playerNum) {
    this.playerNum = playerNum;
    this.active = true;
    this.startTime = performance.now();
    window.addEventListener('resize', this._onResize);
    this.resize();
    this._loop();
  }

  setReadyPlayers(list) {
    this.readyPlayers = new Set(list || []);
  }

  stop() {
    this.active = false;
    window.removeEventListener('resize', this._onResize);
    if (this.rafId) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }
  }

  resize() {
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const w = window.innerWidth;
    const h = window.innerHeight;
    this.canvas.width = Math.round(w * dpr);
    this.canvas.height = Math.round(h * dpr);
    this.canvas.style.width = `${w}px`;
    this.canvas.style.height = `${h}px`;
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.layout = computeBoardLayout(w, h, 1.6);
  }

  _loop() {
    if (!this.active) return;
    this._draw(performance.now());
    this.rafId = requestAnimationFrame(() => this._loop());
  }

  _draw(now) {
    const ctx = this.ctx;
    const l = this.layout;
    const t = (now - this.startTime) * 0.001;
    const myReady = this.readyPlayers.has(this.playerNum);
    const oppReady = this.readyPlayers.has(this.playerNum === 1 ? 2 : 1);
    const bothReady = myReady && oppReady;
    const myAccent = this.playerNum === 1 ? P1_ACCENT : P2_ACCENT;

    ctx.clearRect(0, 0, l.viewportW, l.viewportH);

    // Matte dark surface
    ctx.fillStyle = '#090B10';
    ctx.fillRect(0, 0, l.viewportW, l.viewportH);

    // Ultra-subtle geometric grid inside the board area
    const step = Math.max(20, l.boardW / 12);
    ctx.fillStyle = 'rgba(255, 255, 255, 0.045)';
    for (let x = l.offsetX + step * 0.5; x < l.offsetX + l.boardW; x += step) {
      for (let y = step * 0.5; y < l.viewportH; y += step) {
        ctx.fillRect(x, y, 1.5, 1.5);
      }
    }

    // Playable side boundary hairlines
    const leftGlobal = globalToLocal(this.playerNum, 0, 1).x < 0.5;
    ctx.save();
    ctx.lineWidth = 2;
    ctx.strokeStyle = leftGlobal ? P1_ACCENT : P2_ACCENT;
    ctx.globalAlpha = 0.28;
    ctx.beginPath();
    ctx.moveTo(l.offsetX + 1, 0);
    ctx.lineTo(l.offsetX + 1, l.viewportH);
    ctx.stroke();

    ctx.strokeStyle = leftGlobal ? P2_ACCENT : P1_ACCENT;
    ctx.beginPath();
    ctx.moveTo(l.offsetX + l.boardW - 1, 0);
    ctx.lineTo(l.offsetX + l.boardW - 1, l.viewportH);
    ctx.stroke();
    ctx.restore();

    // Subtle top ambient wash when syncing/ready
    const wash = ctx.createLinearGradient(0, 0, 0, 120);
    const washColor = bothReady
      ? 'rgba(45, 212, 160, 0.20)'
      : myReady
      ? this.playerNum === 1
        ? 'rgba(34, 211, 238, 0.14)'
        : 'rgba(255, 79, 94, 0.14)'
      : 'rgba(255, 255, 255, 0.05)';
    wash.addColorStop(0, washColor);
    wash.addColorStop(1, 'rgba(9, 11, 16, 0)');
    ctx.fillStyle = wash;
    ctx.fillRect(l.offsetX, 0, l.boardW, 120);

    // Top-edge hardware ruler line
    ctx.fillStyle = bothReady ? MINT : 'rgba(255, 255, 255, 0.22)';
    ctx.fillRect(l.offsetX, 0, l.boardW, 2);

    // Fluid horizontal sync sweep scanning across the seam
    const sweepPos = 0.5 + 0.45 * Math.sin(t * (bothReady ? 3.8 : 1.65));
    const sweepX = l.offsetX + sweepPos * l.boardW;
    const sweepGrad = ctx.createLinearGradient(sweepX - 54, 0, sweepX + 54, 0);
    sweepGrad.addColorStop(0, 'rgba(255,255,255,0)');
    sweepGrad.addColorStop(0.5, bothReady ? MINT : myReady ? myAccent : '#F3F5F8');
    sweepGrad.addColorStop(1, 'rgba(255,255,255,0)');
    ctx.fillStyle = sweepGrad;
    ctx.fillRect(l.offsetX, 0, l.boardW, bothReady ? 4 : 3);

    // Precision millimeter ruler ticks along top seam (mirrored via globalX!)
    const tickCount = 24;
    for (let i = 0; i <= tickCount; i++) {
      const gx = i / tickCount;
      const local = globalToLocal(this.playerNum, gx, 1);
      const x = l.offsetX + local.x * l.boardW;
      const isCenter = i === tickCount / 2;
      const isQuarter = i % (tickCount / 4) === 0;
      const h = isCenter ? 24 : isQuarter ? 15 : i % 2 === 0 ? 9 : 5;

      ctx.fillStyle = bothReady
        ? MINT
        : isCenter
        ? '#F3F5F8'
        : isQuarter
        ? gx < 0.5
          ? P1_ACCENT
          : P2_ACCENT
        : 'rgba(255, 255, 255, 0.24)';
      ctx.fillRect(x - (isCenter ? 1.5 : 0.75), 0, isCenter ? 3 : 1.5, h);
    }

    // Center alignment half-ring (fuses into a full circle across both phones)
    const cx = l.offsetX + l.boardW * 0.5;
    const ringR = l.boardW * 0.145;
    ctx.save();
    ctx.beginPath();
    ctx.arc(cx, 0, ringR, 0, Math.PI);
    ctx.strokeStyle = bothReady ? MINT : 'rgba(255, 255, 255, 0.28)';
    ctx.lineWidth = bothReady ? 2.5 : 1.5;
    ctx.stroke();

    // Subtle upward chevron indicator at center
    const bob = Math.sin(t * 3.2) * 2.5;
    ctx.beginPath();
    ctx.moveTo(cx - 7, 36 + bob);
    ctx.lineTo(cx, 28 + bob);
    ctx.lineTo(cx + 7, 36 + bob);
    ctx.strokeStyle = bothReady ? MINT : '#F3F5F8';
    ctx.lineWidth = 2;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.stroke();
    ctx.restore();

    // Subtle goal-line tick at bottom edge showing this player's goal side
    ctx.fillStyle = myAccent;
    ctx.globalAlpha = 0.5;
    ctx.fillRect(l.offsetX + l.boardW * 0.27, l.viewportH - 3, l.boardW * 0.46, 3);
    ctx.globalAlpha = 1;
  }
}
