/**
 * DualTable - Top-Edge Seam Calibration Guide Renderer
 * Renders luminous mirrored guides along the top edge (Y = 1 seam) so both players
 * physically align the top bezels of their phones before the countdown begins.
 */

import { globalToLocal, computeBoardLayout } from './coordinates.js';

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
    const pulse = 0.5 + 0.5 * Math.sin(t * 4.0);
    const bothReady = this.readyPlayers.has(1) && this.readyPlayers.has(2);
    const myReady = this.readyPlayers.has(this.playerNum);

    ctx.clearRect(0, 0, l.viewportW, l.viewportH);

    // Subtle dark arcade backdrop
    ctx.fillStyle = '#0B0F1A';
    ctx.fillRect(0, 0, l.viewportW, l.viewportH);

    // Ambient gradient spilling down from the top seam
    const topGlow = ctx.createLinearGradient(0, 0, 0, l.viewportH * 0.48);
    if (bothReady) {
      topGlow.addColorStop(0, `rgba(94, 255, 168, ${0.32 + pulse * 0.14})`);
    } else if (myReady) {
      topGlow.addColorStop(
        0,
        this.playerNum === 1 ? `rgba(0, 240, 255, ${0.30 + pulse * 0.12})` : `rgba(255, 43, 214, ${0.30 + pulse * 0.12})`
      );
    } else {
      topGlow.addColorStop(0, `rgba(120, 175, 255, ${0.18 + pulse * 0.1})`);
    }
    topGlow.addColorStop(1, 'rgba(11, 15, 26, 0)');
    ctx.fillStyle = topGlow;
    ctx.fillRect(0, 0, l.viewportW, l.viewportH * 0.48);

    // Playable side-rail alignment hints
    ctx.save();
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.09)';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([8, 10]);
    ctx.beginPath();
    ctx.moveTo(l.offsetX, 0);
    ctx.lineTo(l.offsetX, l.boardH);
    ctx.moveTo(l.offsetX + l.boardW, 0);
    ctx.lineTo(l.offsetX + l.boardW, l.boardH);
    ctx.stroke();
    ctx.restore();

    // Expanding sonar wave from center seam
    for (let i = 0; i < 3; i++) {
      const phase = (t * 0.75 + i / 3) % 1;
      const r = 18 + phase * l.boardW * 0.52;
      const alpha = (1 - phase) * 0.38;
      ctx.save();
      ctx.beginPath();
      ctx.arc(l.offsetX + l.boardW / 2, 0, r, 0, Math.PI);
      ctx.strokeStyle =
        this.playerNum === 1
          ? `rgba(0, 240, 255, ${alpha})`
          : `rgba(255, 43, 214, ${alpha})`;
      ctx.lineWidth = 2.5;
      ctx.stroke();
      ctx.restore();
    }

    // Mirrored alignment strip right on the top bezel (using global X ticks!)
    // Because P2 uses localX = 1 - globalX, identical colors physically touch across the gap!
    const anchors = [
      { gx: 0.06, color: '#00F0FF', label: 'A' },
      { gx: 0.25, color: '#38BDF8', label: '' },
      { gx: 0.5, color: '#FFFFFF', label: '▲' },
      { gx: 0.75, color: '#F472B6', label: '' },
      { gx: 0.94, color: '#FF2BD6', label: 'B' },
    ];

    // Glowing seam bar
    const barGrad = ctx.createLinearGradient(l.offsetX, 0, l.offsetX + l.boardW, 0);
    const leftGlobalColor = '#00F0FF';
    const rightGlobalColor = '#FF2BD6';
    const startLocal = globalToLocal(this.playerNum, 0, 1).x;
    if (startLocal < 0.5) {
      barGrad.addColorStop(0, leftGlobalColor);
      barGrad.addColorStop(0.5, '#FFFFFF');
      barGrad.addColorStop(1, rightGlobalColor);
    } else {
      barGrad.addColorStop(0, rightGlobalColor);
      barGrad.addColorStop(0.5, '#FFFFFF');
      barGrad.addColorStop(1, leftGlobalColor);
    }

    ctx.save();
    ctx.shadowColor = '#FFFFFF';
    ctx.shadowBlur = 18 + pulse * 14;
    ctx.fillStyle = barGrad;
    ctx.fillRect(l.offsetX, 0, l.boardW, 7 + pulse * 3);
    ctx.restore();

    // Matching half-circle at the center seam (forms a complete circle with the other phone)
    ctx.save();
    ctx.beginPath();
    ctx.arc(l.offsetX + l.boardW * 0.5, 0, l.boardW * 0.16, 0, Math.PI);
    ctx.strokeStyle = `rgba(255, 255, 255, ${0.45 + pulse * 0.35})`;
    ctx.lineWidth = 3;
    ctx.shadowColor = '#FFFFFF';
    ctx.shadowBlur = 14;
    ctx.stroke();
    ctx.restore();

    // Upward chevrons & color-coded alignment ticks across the top edge
    for (const anchor of anchors) {
      const local = globalToLocal(this.playerNum, anchor.gx, 1);
      const x = l.offsetX + local.x * l.boardW;
      const isCenter = Math.abs(anchor.gx - 0.5) < 0.01;
      const tickH = isCenter ? 46 : 28;

      ctx.save();
      ctx.strokeStyle = anchor.color;
      ctx.fillStyle = anchor.color;
      ctx.shadowColor = anchor.color;
      ctx.shadowBlur = isCenter ? 20 : 12;
      ctx.lineWidth = isCenter ? 4 : 3;

      ctx.beginPath();
      ctx.moveTo(x, 4);
      ctx.lineTo(x, tickH);
      ctx.stroke();

      // Animated chevron arrows pointing UP toward the seam
      const bob = Math.sin(t * 5.2 + anchor.gx * 4) * 5;
      const tipY = (isCenter ? 16 : 14) + bob;
      const spread = isCenter ? 14 : 9;
      ctx.beginPath();
      ctx.moveTo(x - spread, tipY + spread * 0.9);
      ctx.lineTo(x, tipY);
      ctx.lineTo(x + spread, tipY + spread * 0.9);
      ctx.stroke();
      ctx.restore();
    }

    // Subtle bottom player edge accent
    const myColor = this.playerNum === 1 ? '#00F0FF' : '#FF2BD6';
    const bottomGlow = ctx.createLinearGradient(0, l.viewportH, 0, l.viewportH - 120);
    bottomGlow.addColorStop(0, this.playerNum === 1 ? 'rgba(0, 240, 255, 0.16)' : 'rgba(255, 43, 214, 0.16)');
    bottomGlow.addColorStop(1, 'rgba(11, 15, 26, 0)');
    ctx.fillStyle = bottomGlow;
    ctx.fillRect(0, l.viewportH - 120, l.viewportW, 120);

    ctx.fillStyle = myColor;
    ctx.globalAlpha = 0.55;
    ctx.fillRect(l.offsetX + l.boardW * 0.325, l.viewportH - 4, l.boardW * 0.35, 4);
    ctx.globalAlpha = 1;
  }
}
