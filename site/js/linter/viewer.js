import { formatLength } from './machines.js';

const Z_STRIP_HEIGHT = 82;
const PADDING = 24;

function getPalette() {
  const isLight = document.documentElement.dataset.theme === 'light';
  if (isLight) {
    return {
      bg: '#f4f6f8',
      panel: '#e6eaef',
      grid: 'rgba(15, 23, 42, 0.08)',
      bedStroke: '#64748b',
      stockFill: 'rgba(180, 130, 70, 0.14)',
      stockStroke: '#92400e',
      rapid: '#d97706',
      cut: '#0f766e',
      error: '#dc2626',
      warning: '#b45309',
      highlight: '#f43f5e',
      text: '#0f172a',
      muted: '#475569',
      spoilboard: 'rgba(220, 38, 38, 0.14)',
      stockBand: 'rgba(15, 118, 110, 0.12)',
      divider: 'rgba(15, 23, 42, 0.16)',
    };
  }
  return {
    bg: '#0c1118',
    panel: '#121923',
    grid: 'rgba(226, 232, 240, 0.06)',
    bedStroke: '#475569',
    stockFill: 'rgba(245, 158, 11, 0.10)',
    stockStroke: '#d97706',
    rapid: '#f59e0b',
    cut: '#2dd4bf',
    error: '#ef4444',
    warning: '#fbbf24',
    highlight: '#fb7185',
    text: '#e2e8f0',
    muted: '#94a3b8',
    spoilboard: 'rgba(239, 68, 68, 0.18)',
    stockBand: 'rgba(45, 212, 191, 0.10)',
    divider: 'rgba(226, 232, 240, 0.14)',
  };
}

export class ToolpathViewer {
  constructor(canvas) {
    this.canvas = canvas;
    this.ctx = canvas.getContext('2d');
    this.result = null;
    this.highlightMoveIndex = null;
    this.highlightLine = null;
    this.zoom = 1;
    this.panX = 0;
    this.panY = 0;
    this._dragging = false;
    this._lastX = 0;
    this._lastY = 0;
    this._width = 640;
    this._height = 420;
    this._bindEvents();
    this.resize();
  }

  _bindEvents() {
    this._onResize = () => this.resize();
    this._onWheel = (e) => {
      e.preventDefault();
      const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
      const nextZoom = Math.max(0.15, Math.min(25, this.zoom * factor));
      const rect = this.canvas.getBoundingClientRect();
      const mx = e.clientX - rect.left;
      const my = e.clientY - rect.top;
      this.panX = mx - ((mx - this.panX) * nextZoom) / this.zoom;
      this.panY = my - ((my - this.panY) * nextZoom) / this.zoom;
      this.zoom = nextZoom;
      this.render();
    };
    this._onPointerDown = (e) => {
      this._dragging = true;
      this._lastX = e.clientX;
      this._lastY = e.clientY;
      this.canvas.setPointerCapture?.(e.pointerId);
    };
    this._onPointerMove = (e) => {
      if (!this._dragging) return;
      this.panX += e.clientX - this._lastX;
      this.panY += e.clientY - this._lastY;
      this._lastX = e.clientX;
      this._lastY = e.clientY;
      this.render();
    };
    this._onPointerUp = () => {
      this._dragging = false;
    };
    this._onDblClick = () => this.fitView();

    window.addEventListener('resize', this._onResize);
    this.canvas.addEventListener('wheel', this._onWheel, { passive: false });
    this.canvas.addEventListener('pointerdown', this._onPointerDown);
    this.canvas.addEventListener('pointermove', this._onPointerMove);
    this.canvas.addEventListener('pointerup', this._onPointerUp);
    this.canvas.addEventListener('pointercancel', this._onPointerUp);
    this.canvas.addEventListener('dblclick', this._onDblClick);
  }

  destroy() {
    window.removeEventListener('resize', this._onResize);
    this.canvas.removeEventListener('wheel', this._onWheel);
    this.canvas.removeEventListener('pointerdown', this._onPointerDown);
    this.canvas.removeEventListener('pointermove', this._onPointerMove);
    this.canvas.removeEventListener('pointerup', this._onPointerUp);
    this.canvas.removeEventListener('pointercancel', this._onPointerUp);
    this.canvas.removeEventListener('dblclick', this._onDblClick);
  }

  resize() {
    const rect = this.canvas.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    this._width = Math.max(240, rect.width || 640);
    this._height = Math.max(220, rect.height || 420);
    this.canvas.width = Math.round(this._width * dpr);
    this.canvas.height = Math.round(this._height * dpr);
    this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    this.render();
  }

  setResult(result, { fit = true } = {}) {
    this.result = result;
    this.highlightMoveIndex = null;
    this.highlightLine = null;
    if (fit) this.fitView();
    else this.render();
  }

  highlightIssue(issue) {
    if (!issue) {
      this.highlightMoveIndex = null;
      this.highlightLine = null;
      this.render();
      return;
    }
    this.highlightMoveIndex = typeof issue.moveIndex === 'number' ? issue.moveIndex : null;
    this.highlightLine = issue.line ?? null;
    this.render();
  }

  zoomBy(factor) {
    const cx = this._width / 2;
    const cy = (this._height - Z_STRIP_HEIGHT) / 2;
    const nextZoom = Math.max(0.15, Math.min(25, this.zoom * factor));
    this.panX = cx - ((cx - this.panX) * nextZoom) / this.zoom;
    this.panY = cy - ((cy - this.panY) * nextZoom) / this.zoom;
    this.zoom = nextZoom;
    this.render();
  }

  fitView() {
    const xyH = Math.max(100, this._height - Z_STRIP_HEIGHT);
    const bounds = this.result?.parsed?.bounds;
    const travel = this.result?.machine?.travelMm ?? { x: 1524, y: 2438.4 };
    const minX = bounds ? Math.min(bounds.minX, 0) : 0;
    const maxX = bounds ? Math.max(bounds.maxX, travel.x * 0.15) : travel.x;
    const minY = bounds ? Math.min(bounds.minY, 0) : 0;
    const maxY = bounds ? Math.max(bounds.maxY, travel.y * 0.15) : travel.y;
    const worldW = Math.max(20, maxX - minX);
    const worldH = Math.max(20, maxY - minY);
    const sx = (this._width - PADDING * 2) / worldW;
    const sy = (xyH - PADDING * 2) / worldH;
    this.zoom = Math.max(0.05, Math.min(sx, sy));
    const cx = (minX + maxX) / 2;
    const cy = (minY + maxY) / 2;
    this.panX = this._width / 2 - cx * this.zoom;
    this.panY = xyH / 2 + cy * this.zoom;
    this.render();
  }

  _toScreen(xMm, yMm) {
    return [this.panX + xMm * this.zoom, this.panY - yMm * this.zoom];
  }

  render() {
    const ctx = this.ctx;
    const p = getPalette();
    const w = this._width;
    const h = this._height;
    const xyH = Math.max(100, h - Z_STRIP_HEIGHT);

    ctx.fillStyle = p.bg;
    ctx.fillRect(0, 0, w, h);

    if (!this.result) {
      ctx.fillStyle = p.muted;
      ctx.font = '13px ui-monospace, SFMono-Regular, Menlo, monospace';
      ctx.textAlign = 'center';
      ctx.fillText('Load or paste G-code to preview XY toolpaths and Z depth.', w / 2, xyH / 2);
      return;
    }

    const { machine, parsed, issues, units } = this.result;

    const moveSeverity = new Map();
    for (const issue of issues) {
      if (typeof issue.moveIndex !== 'number') continue;
      const cur = moveSeverity.get(issue.moveIndex);
      if (issue.severity === 'error' || !cur) {
        moveSeverity.set(issue.moveIndex, issue.severity);
      }
    }

    ctx.save();
    ctx.beginPath();
    ctx.rect(0, 0, w, xyH);
    ctx.clip();

    const [ox, oy] = this._toScreen(0, 0);
    ctx.strokeStyle = p.grid;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, oy);
    ctx.lineTo(w, oy);
    ctx.moveTo(ox, 0);
    ctx.lineTo(ox, xyH);
    ctx.stroke();

    const [bx0, by0] = this._toScreen(0, 0);
    const [bx1, by1] = this._toScreen(machine.travelMm.x, machine.travelMm.y);
    ctx.strokeStyle = p.bedStroke;
    ctx.lineWidth = 1.25;
    ctx.setLineDash([6, 5]);
    ctx.strokeRect(bx0, by1, bx1 - bx0, by0 - by1);
    ctx.setLineDash([]);

    if (parsed.cutBounds) {
      const cb = parsed.cutBounds;
      const [sx0, sy0] = this._toScreen(cb.minX, cb.minY);
      const [sx1, sy1] = this._toScreen(cb.maxX, cb.maxY);
      ctx.fillStyle = p.stockFill;
      ctx.fillRect(sx0, sy1, sx1 - sx0, sy0 - sy1);
      ctx.strokeStyle = p.stockStroke;
      ctx.lineWidth = 1;
      ctx.strokeRect(sx0, sy1, sx1 - sx0, sy0 - sy1);
    }

    for (let i = 0; i < parsed.moves.length; i++) {
      const move = parsed.moves[i];
      const sev = moveSeverity.get(i);
      const isHighlighted = i === this.highlightMoveIndex || (this.highlightMoveIndex === null && this.highlightLine === move.line);

      let color = move.type === 'G0' ? p.rapid : p.cut;
      let width = move.type === 'G0' ? 1.25 : 2;
      if (sev === 'warning') {
        color = p.warning;
        width = 2.4;
      }
      if (sev === 'error') {
        color = p.error;
        width = 2.6;
      }
      if (isHighlighted) {
        color = p.highlight;
        width = 4.2;
      }

      ctx.strokeStyle = color;
      ctx.lineWidth = width;
      ctx.setLineDash(move.type === 'G0' && !isHighlighted ? [5, 4] : []);
      ctx.beginPath();
      for (let k = 0; k < move.points.length; k++) {
        const [sx, sy] = this._toScreen(move.points[k][0], move.points[k][1]);
        if (k === 0) ctx.moveTo(sx, sy);
        else ctx.lineTo(sx, sy);
      }
      ctx.stroke();

      if (isHighlighted && move.points.length > 0) {
        ctx.setLineDash([]);
        const end = move.points[move.points.length - 1];
        const [ex, ey] = this._toScreen(end[0], end[1]);
        ctx.strokeStyle = p.highlight;
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.arc(ex, ey, 8, 0, Math.PI * 2);
        ctx.stroke();
      }
    }
    ctx.setLineDash([]);

    // Origin marker
    ctx.fillStyle = p.cut;
    ctx.beginPath();
    ctx.arc(ox, oy, 3.5, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = p.muted;
    ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'left';
    ctx.fillText('(0,0)', ox + 6, oy - 6);

    ctx.restore();

    // Z-Profile Strip
    this._renderZStrip(ctx, w, xyH, Z_STRIP_HEIGHT, p, moveSeverity, units);
  }

  _renderZStrip(ctx, w, yTop, h, p, moveSeverity) {
    const { parsed, stockTopMm, stockBottomMm, maxCutDepthLimitMm, units } = this.result;

    ctx.fillStyle = p.panel;
    ctx.fillRect(0, yTop, w, h);
    ctx.strokeStyle = p.divider;
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(0, yTop + 0.5);
    ctx.lineTo(w, yTop + 0.5);
    ctx.stroke();

    const padL = 78;
    const padR = 14;
    const padT = 16;
    const padB = 12;
    const plotW = Math.max(40, w - padL - padR);
    const plotH = Math.max(20, h - padT - padB);

    const zMinData = parsed.bounds ? parsed.bounds.minZ : stockBottomMm;
    const zMaxData = parsed.bounds ? parsed.bounds.maxZ : stockTopMm + 10;
    const zMin = Math.min(zMinData, maxCutDepthLimitMm, stockBottomMm) - 2;
    const zMax = Math.max(zMaxData, stockTopMm) + 2;
    const zSpan = Math.max(1, zMax - zMin);

    const mapZ = (zMm) => yTop + padT + ((zMax - zMm) / zSpan) * plotH;

    // Stock band
    const topY = mapZ(stockTopMm);
    const botY = mapZ(stockBottomMm);
    ctx.fillStyle = p.stockBand;
    ctx.fillRect(padL, topY, plotW, Math.max(1, botY - topY));

    // Spoilboard gouge zone
    const limitY = mapZ(maxCutDepthLimitMm);
    ctx.fillStyle = p.spoilboard;
    ctx.fillRect(padL, limitY, plotW, Math.max(0, yTop + padT + plotH - limitY));

    // Stock top dashed line
    ctx.strokeStyle = p.stockStroke;
    ctx.setLineDash([4, 3]);
    ctx.beginPath();
    ctx.moveTo(padL, topY);
    ctx.lineTo(padL + plotW, topY);
    ctx.stroke();
    ctx.setLineDash([]);

    // Labels
    ctx.fillStyle = p.muted;
    ctx.font = '10px ui-monospace, SFMono-Regular, Menlo, monospace';
    ctx.textAlign = 'right';
    ctx.fillText('Z PROFILE', padL - 8, yTop + 12);
    ctx.fillText(formatLength(stockTopMm, units, 2), padL - 8, topY + 3);
    ctx.fillStyle = p.error;
    ctx.fillText(formatLength(maxCutDepthLimitMm, units, 2), padL - 8, limitY + 3);

    // Draw Z path across move sequence
    const total = parsed.moves.length;
    if (total === 0) return;
    for (let i = 0; i < total; i++) {
      const m = parsed.moves[i];
      const x0 = padL + (i / total) * plotW;
      const x1 = padL + ((i + 1) / total) * plotW;
      const z0 = mapZ(m.from.z);
      const z1 = mapZ(m.to.z);
      const sev = moveSeverity.get(i);
      const isHighlighted = i === this.highlightMoveIndex || (this.highlightMoveIndex === null && this.highlightLine === m.line);

      ctx.strokeStyle = isHighlighted
        ? p.highlight
        : sev === 'error'
          ? p.error
          : sev === 'warning'
            ? p.warning
            : m.type === 'G0'
              ? p.rapid
              : p.cut;
      ctx.lineWidth = isHighlighted ? 3.5 : sev === 'error' ? 2.2 : 1.5;
      ctx.beginPath();
      ctx.moveTo(x0, z0);
      ctx.lineTo(x1, z1);
      ctx.stroke();
    }
  }
}
