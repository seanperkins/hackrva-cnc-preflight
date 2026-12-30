import { applyDogbones, roundedRectPoints } from './dogbone.js';
import { INCH_TO_MM } from '../linter/machines.js';

const PARAMETRIC_LIMITS = Object.freeze({
  MAX_DOG_GRID: 1600,
  MAX_BIT_HOLES_PER_ROW: 200,
  MAX_BIT_HOLES_TOTAL: 600,
  MAX_CLAMPS: 24,
  MAX_FINGERS_PER_EDGE: 99,
  MAX_SLOTS: 8,
});

function assertBound(value, max, label) {
  if (!Number.isFinite(value) || value > max) {
    throw new Error(`${label} exceeds the safe browser limit of ${max} (got ${value}). Reduce the size or count and try again.`);
  }
}

function assertFiniteDimensions(width, height, label) {
  if (!Number.isFinite(width) || !Number.isFinite(height) || !(width > 0) || !(height > 0)) {
    throw new Error(`${label} dimensions overflowed finite bounds. Reduce the size or spacing and try again.`);
  }
}

function convert(valIn, units) {
  return units === 'inch' ? valIn : Number((valIn * INCH_TO_MM).toFixed(3));
}

function fmt(val, units) {
  return `${val.toFixed(units === 'inch' ? 3 : 1)} ${units === 'inch' ? 'in' : 'mm'}`;
}

function num(value, fallback, min = 0) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, n);
}

function rectEntity(x, y, w, h, layer = 'CUT_OUTSIDE', cornerRadius = 0) {
  return {
    type: 'polyline',
    layer,
    closed: true,
    points: roundedRectPoints(x, y, w, h, cornerRadius, 8),
  };
}

function translatePoly(pts, dx, dy) {
  return pts.map(([x, y]) => [x + dx, y + dy]);
}

function fingerEdge(p0, p1, outward, thickness, fingerWidth, clearance, mode) {
  const dx = p1[0] - p0[0];
  const dy = p1[1] - p0[1];
  const len = Math.hypot(dx, dy);
  if (mode === 'flat' || !(fingerWidth > 0) || len < fingerWidth * 1.5) {
    return [[p0[0], p0[1]]];
  }
  const ux = dx / len;
  const uy = dy / len;
  const nx = outward[0];
  const ny = outward[1];

  let count = Math.max(3, Math.floor(len / fingerWidth));
  if (count % 2 === 0) count += 1;
  assertBound(count, PARAMETRIC_LIMITS.MAX_FINGERS_PER_EDGE, 'Fingers per box edge');
  const seg = len / count;
  if (!Number.isFinite(seg) || clearance >= seg - 1e-6) {
    throw new Error(`Fit clearance (${clearance.toFixed(3)}) must be smaller than finger segment width (${seg.toFixed(3)}) to prevent self-intersecting joints.`);
  }
  const pts = [[p0[0], p0[1]]];

  for (let i = 0; i < count; i++) {
    const isOut = mode === 'tabs' && i % 2 === 1;
    const isIn = mode === 'slots' && i % 2 === 1;

    const s0 = i * seg;
    const s1 = (i + 1) * seg;

    if (isOut) {
      const a0 = s0 + clearance / 2;
      const a1 = s1 - clearance / 2;
      pts.push([p0[0] + ux * a0, p0[1] + uy * a0]);
      pts.push([p0[0] + ux * a0 + nx * thickness, p0[1] + uy * a0 + ny * thickness]);
      pts.push([p0[0] + ux * a1 + nx * thickness, p0[1] + uy * a1 + ny * thickness]);
      pts.push([p0[0] + ux * a1, p0[1] + uy * a1]);
    } else if (isIn) {
      const a0 = s0 - clearance / 2;
      const a1 = s1 + clearance / 2;
      pts.push([p0[0] + ux * a0, p0[1] + uy * a0]);
      pts.push([p0[0] + ux * a0 - nx * thickness, p0[1] + uy * a0 - ny * thickness]);
      pts.push([p0[0] + ux * a1 - nx * thickness, p0[1] + uy * a1 - ny * thickness]);
      pts.push([p0[0] + ux * a1, p0[1] + uy * a1]);
    } else if (i > 0) {
      pts.push([p0[0] + ux * s0, p0[1] + uy * s0]);
    }
  }
  return pts;
}

function buildFingerPanel(w, h, thickness, fingerWidth, clearance, modes, bitDiameter) {
  const raw = [
    ...fingerEdge([0, 0], [w, 0], [0, -1], thickness, fingerWidth, clearance, modes.bottom),
    ...fingerEdge([w, 0], [w, h], [1, 0], thickness, fingerWidth, clearance, modes.right),
    ...fingerEdge([w, h], [0, h], [0, 1], thickness, fingerWidth, clearance, modes.top),
    ...fingerEdge([0, h], [0, 0], [-1, 0], thickness, fingerWidth, clearance, modes.left),
  ];

  // Clean duplicate adjacent vertices before dogbone detection
  const dedup = [];
  for (const p of raw) {
    const prev = dedup[dedup.length - 1];
    if (!prev || Math.hypot(p[0] - prev[0], p[1] - prev[1]) > 1e-5) {
      dedup.push(p);
    }
  }
  if (dedup.length > 1) {
    const first = dedup[0];
    const last = dedup[dedup.length - 1];
    if (Math.hypot(first[0] - last[0], first[1] - last[1]) < 1e-5) {
      dedup.pop();
    }
  }

  return applyDogbones(dedup, bitDiameter);
}

export const TEMPLATES = Object.freeze([
  {
    id: 'bench-dog-grid',
    name: 'MFT / Spoilboard Bench Dog Grid',
    description: 'Precision dog-hole matrix for HackRVA spoilboards and MFT tops (20 mm or 3/4 in dogs).',
    params: [
      { key: 'boardWidth', label: 'Board Width', defaultIn: 24, defaultMm: 600, min: 4 },
      { key: 'boardHeight', label: 'Board Height', defaultIn: 24, defaultMm: 600, min: 4 },
      { key: 'holeDiameter', label: 'Dog Hole Diameter', defaultIn: 0.75, defaultMm: 20, min: 0.2 },
      { key: 'pitch', label: 'Grid Pitch', defaultIn: 4, defaultMm: 96, min: 1 },
      { key: 'margin', label: 'Edge Margin', defaultIn: 2, defaultMm: 50, min: 0.25 },
    ],
    generate(values, units = 'mm') {
      const boardW = num(values.boardWidth, convert(24, units), 1);
      const boardH = num(values.boardHeight, convert(24, units), 1);
      const holeD = num(values.holeDiameter, units === 'inch' ? 0.75 : 20, 0.1);
      const pitch = num(values.pitch, units === 'inch' ? 4 : 96, holeD * 1.5);
      const margin = num(values.margin, units === 'inch' ? 2 : 50, 0);

      if (margin + 1e-9 < holeD / 2) {
        throw new Error(`Edge margin (${fmt(margin, units)}) must be at least half the dog hole diameter (${fmt(holeD / 2, units)}) so holes stay inside the board.`);
      }
      if (boardW + 1e-9 < margin * 2 || boardH + 1e-9 < margin * 2) {
        throw new Error(`Board dimensions must be at least twice the edge margin (${fmt(margin * 2, units)}).`);
      }

      const entities = [rectEntity(0, 0, boardW, boardH, 'CUT_OUTSIDE', 0)];
      const usableW = Math.max(0, boardW - margin * 2);
      const usableH = Math.max(0, boardH - margin * 2);
      const cols = Math.max(1, Math.floor(usableW / pitch + 1e-9) + 1);
      const rows = Math.max(1, Math.floor(usableH / pitch + 1e-9) + 1);
      assertBound(cols * rows, PARAMETRIC_LIMITS.MAX_DOG_GRID, 'Bench dog hole count');
      const startX = (boardW - (cols - 1) * pitch) / 2;
      const startY = (boardH - (rows - 1) * pitch) / 2;
      if (!Number.isFinite(pitch) || !Number.isFinite(startX) || !Number.isFinite(startY)) {
        throw new Error('Bench dog grid spacing overflowed finite bounds. Reduce the hole diameter or pitch and try again.');
      }

      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          entities.push({
            type: 'circle',
            layer: 'DRILL',
            cx: startX + c * pitch,
            cy: startY + r * pitch,
            r: holeD / 2,
          });
        }
      }

      const holeCount = rows * cols;
      return {
        id: this.id,
        title: this.name,
        units,
        width: boardW,
        height: boardH,
        entities,
        cutList: [
          { item: 'Bench Dog Board', qty: 1, dims: `${fmt(boardW, units)} × ${fmt(boardH, units)}`, layer: 'CUT_OUTSIDE', notes: 'Outer perimeter' },
          { item: 'Dog Holes', qty: holeCount, dims: `Ø ${fmt(holeD, units)}`, layer: 'DRILL', notes: `${cols} × ${rows} grid @ ${fmt(pitch, units)} pitch` },
        ],
      };
    },
  },
  {
    id: 'router-bit-tray',
    name: 'Router Bit & Collet Storage Tray',
    description: 'Shop organizer with 1/2", 1/4", and 1/8" shank holes plus ER20 collet pockets.',
    params: [
      { key: 'halfCount', label: '1/2" Bit Holes', defaultIn: 6, defaultMm: 6, min: 0, max: PARAMETRIC_LIMITS.MAX_BIT_HOLES_PER_ROW, integer: true },
      { key: 'quarterCount', label: '1/4" Bit Holes', defaultIn: 8, defaultMm: 8, min: 0, max: PARAMETRIC_LIMITS.MAX_BIT_HOLES_PER_ROW, integer: true },
      { key: 'eighthCount', label: '1/8" Bit Holes', defaultIn: 8, defaultMm: 8, min: 0, max: PARAMETRIC_LIMITS.MAX_BIT_HOLES_PER_ROW, integer: true },
      { key: 'er20Count', label: 'ER20 Collet Pockets', defaultIn: 4, defaultMm: 4, min: 0, max: PARAMETRIC_LIMITS.MAX_BIT_HOLES_PER_ROW, integer: true },
      { key: 'clearance', label: 'Hole Clearance', defaultIn: 0.02, defaultMm: 0.5, min: 0 },
      { key: 'margin', label: 'Tray Border', defaultIn: 0.75, defaultMm: 18, min: 0.2 },
    ],
    generate(values, units = 'mm') {
      const halfCount = Math.round(num(values.halfCount, 6, 0));
      const quarterCount = Math.round(num(values.quarterCount, 8, 0));
      const eighthCount = Math.round(num(values.eighthCount, 8, 0));
      const er20Count = Math.round(num(values.er20Count, 4, 0));
      assertBound(halfCount, PARAMETRIC_LIMITS.MAX_BIT_HOLES_PER_ROW, '1/2" bit hole count');
      assertBound(quarterCount, PARAMETRIC_LIMITS.MAX_BIT_HOLES_PER_ROW, '1/4" bit hole count');
      assertBound(eighthCount, PARAMETRIC_LIMITS.MAX_BIT_HOLES_PER_ROW, '1/8" bit hole count');
      assertBound(er20Count, PARAMETRIC_LIMITS.MAX_BIT_HOLES_PER_ROW, 'ER20 collet pocket count');
      assertBound(halfCount + quarterCount + eighthCount + er20Count, PARAMETRIC_LIMITS.MAX_BIT_HOLES_TOTAL, 'Total tray holes and pockets');
      const clearance = num(values.clearance, units === 'inch' ? 0.02 : 0.5, 0);
      const margin = num(values.margin, units === 'inch' ? 0.75 : 18, 0.2);

      const rows = [
        { label: '1/2" shank', count: halfCount, dia: convert(0.5, units) + clearance, pitch: convert(1.15, units), layer: 'DRILL' },
        { label: '1/4" shank', count: quarterCount, dia: convert(0.25, units) + clearance, pitch: convert(0.85, units), layer: 'DRILL' },
        { label: '1/8" shank', count: eighthCount, dia: convert(0.125, units) + clearance, pitch: convert(0.75, units), layer: 'DRILL' },
        { label: 'ER20 collet pocket', count: er20Count, dia: convert(1.02, units) + clearance, pitch: convert(1.65, units), layer: 'POCKET' },
      ].filter((r) => r.count > 0);

      for (const row of rows) {
        if (!Number.isFinite(row.dia) || (row.count > 1 && row.dia >= row.pitch - 1e-6)) {
          throw new Error(`${row.label} diameter (${fmt(row.dia, units)}) overlaps adjacent holes at ${fmt(row.pitch, units)} pitch. Reduce hole clearance.`);
        }
      }

      const rowGap = convert(0.65, units);
      const maxRowSpan = rows.length
        ? Math.max(...rows.map((r) => (r.count - 1) * r.pitch + r.dia))
        : convert(6, units);
      const trayW = maxRowSpan + margin * 2;
      const trayH = rows.length
        ? rows.reduce((sum, r) => sum + r.dia, 0) + (rows.length - 1) * rowGap + margin * 2
        : convert(4, units);
      assertFiniteDimensions(trayW, trayH, 'Router bit tray');

      const entities = [rectEntity(0, 0, trayW, trayH, 'CUT_OUTSIDE', convert(0.25, units))];
      const cutList = [
        { item: 'Tray Body', qty: 1, dims: `${fmt(trayW, units)} × ${fmt(trayH, units)}`, layer: 'CUT_OUTSIDE', notes: 'Rounded corner profile' },
      ];

      let yCursor = margin;
      for (const row of rows) {
        const cy = yCursor + row.dia / 2;
        const rowSpan = (row.count - 1) * row.pitch;
        const startX = (trayW - rowSpan) / 2;
        for (let i = 0; i < row.count; i++) {
          entities.push({
            type: 'circle',
            layer: row.layer,
            cx: startX + i * row.pitch,
            cy,
            r: row.dia / 2,
          });
        }
        cutList.push({
          item: row.label,
          qty: row.count,
          dims: `Ø ${fmt(row.dia, units)}`,
          layer: row.layer,
          notes: row.layer === 'POCKET' ? 'Blind pocket' : 'Drill / bore',
        });
        yCursor += row.dia + rowGap;
      }

      return { id: this.id, title: this.name, units, width: trayW, height: trayH, entities, cutList };
    },
  },
  {
    id: 'avid-holddown-clamps',
    name: 'Avid T-Track Hold-Down & Cam Clamps',
    description: 'Slotted hold-down bars plus eccentric cam clamp lobes for 5/16" or M8 T-track bolts.',
    params: [
      { key: 'clampLength', label: 'Clamp Length', defaultIn: 5, defaultMm: 125, min: 2 },
      { key: 'clampWidth', label: 'Clamp Width', defaultIn: 1.5, defaultMm: 38, min: 0.75 },
      { key: 'slotWidth', label: 'Bolt Slot Width', defaultIn: 0.34, defaultMm: 8.5, min: 0.15 },
      { key: 'camRadius', label: 'Cam Base Radius', defaultIn: 1.1, defaultMm: 28, min: 0.5 },
      { key: 'quantity', label: 'Quantity (each)', defaultIn: 4, defaultMm: 4, min: 1, max: PARAMETRIC_LIMITS.MAX_CLAMPS, integer: true },
    ],
    generate(values, units = 'mm') {
      const len = num(values.clampLength, convert(5, units), convert(2, units));
      const wid = num(values.clampWidth, convert(1.5, units), convert(0.75, units));
      const slotW = Math.min(wid * 0.5, num(values.slotWidth, convert(0.34, units), convert(0.15, units)));
      const camR = num(values.camRadius, convert(1.1, units), convert(0.5, units));
      const qty = Math.round(num(values.quantity, 4, 1));
      assertBound(qty, PARAMETRIC_LIMITS.MAX_CLAMPS, 'Clamp quantity');
      const gap = convert(0.45, units);

      const entities = [];
      // Hold-down bars stacked on the left column
      for (let i = 0; i < qty; i++) {
        const y = i * (wid + gap);
        entities.push(rectEntity(0, y, len, wid, 'CUT_OUTSIDE', wid * 0.42));
        const slotLen = Math.max(slotW * 2, len * 0.56);
        const slotX = (len - slotLen) / 2;
        const slotY = y + (wid - slotW) / 2;
        entities.push(rectEntity(slotX, slotY, slotLen, slotW, 'CUT_INSIDE', slotW / 2));
      }

      // Eccentric cam clamp lobes on the right column
      const camXStart = len + gap * 2 + camR;
      const ecc = camR * 0.28;
      for (let i = 0; i < qty; i++) {
        const cx = camXStart;
        const cy = camR + i * (camR * 2.4 + gap);
        const lobePts = [];
        const steps = 40;
        for (let s = 0; s < steps; s++) {
          const theta = (s / steps) * Math.PI * 2;
          const r = camR + ecc * (0.5 - 0.5 * Math.cos(theta));
          lobePts.push([cx + r * Math.cos(theta), cy + r * Math.sin(theta)]);
        }
        entities.push({ type: 'polyline', layer: 'CUT_OUTSIDE', closed: true, points: lobePts });
        entities.push({ type: 'circle', layer: 'DRILL', cx, cy, r: slotW / 2 });
      }

      const totalW = camXStart + camR + ecc;
      const totalH = Math.max(
        qty * wid + (qty - 1) * gap,
        qty * camR * 2.4 + (qty - 1) * gap,
      );
      assertFiniteDimensions(totalW, totalH, 'Hold-down clamps');

      return {
        id: this.id,
        title: this.name,
        units,
        width: totalW,
        height: totalH,
        entities,
        cutList: [
          { item: 'Slotted Hold-Down Bar', qty, dims: `${fmt(len, units)} × ${fmt(wid, units)}`, layer: 'CUT_OUTSIDE', notes: `Bolt slot ${fmt(slotW, units)}` },
          { item: 'Eccentric Cam Lobe', qty, dims: `R ${fmt(camR, units)} + ${fmt(ecc, units)} cam throw`, layer: 'CUT_OUTSIDE', notes: `Pivot Ø ${fmt(slotW, units)}` },
        ],
      };
    },
  },
  {
    id: 'dogbone-finger-box',
    name: 'Dogbone Finger-Joint Shop Box',
    description: 'All 5 or 6 interlocking panels with exact CNC dogbone reliefs on every internal slot corner.',
    params: [
      { key: 'boxWidth', label: 'Box Width (X)', defaultIn: 10, defaultMm: 250, min: 3 },
      { key: 'boxDepth', label: 'Box Depth (Y)', defaultIn: 6, defaultMm: 150, min: 3 },
      { key: 'boxHeight', label: 'Box Height (Z)', defaultIn: 4, defaultMm: 100, min: 2 },
      { key: 'thickness', label: 'Material Thickness', defaultIn: 0.5, defaultMm: 12, min: 0.1 },
      { key: 'fingerWidth', label: 'Finger Width', defaultIn: 1, defaultMm: 25, min: 0.3 },
      { key: 'clearance', label: 'Fit Clearance', defaultIn: 0.01, defaultMm: 0.25, min: 0 },
      { key: 'bitDiameter', label: 'Bit Diameter', defaultIn: 0.25, defaultMm: 6.35, min: 0.0625 },
      { key: 'includeLid', label: 'Include Lid (1=yes, 0=no)', defaultIn: 1, defaultMm: 1, min: 0, integer: true },
    ],
    generate(values, units = 'mm') {
      const W = num(values.boxWidth, convert(10, units), convert(3, units));
      const D = num(values.boxDepth, convert(6, units), convert(3, units));
      const H = num(values.boxHeight, convert(4, units), convert(2, units));
      const T = num(values.thickness, convert(0.5, units), convert(0.1, units));
      const fw = num(values.fingerWidth, convert(1, units), T * 1.2);
      const clr = num(values.clearance, convert(0.01, units), 0);
      const bitD = num(values.bitDiameter, convert(0.25, units), 0.01);
      const includeLid = Number(values.includeLid ?? 1) >= 1;
      const gap = Math.max(bitD * 2.5, convert(0.6, units));
      if (T * 2 + bitD >= Math.min(W, D, H) - 1e-6) {
        throw new Error(`Material thickness (${fmt(T, units)}) leaves too little wall between opposite finger slots and dogbone reliefs; 2 × thickness + bit diameter must be less than the smallest box dimension.`);
      }

      const topMode = includeLid ? 'slots' : 'flat';
      const panelDefs = [
        { name: 'Bottom', w: W, h: D, modes: { bottom: 'tabs', right: 'tabs', top: 'tabs', left: 'tabs' } },
        { name: 'Front', w: W, h: H, modes: { bottom: 'slots', right: 'tabs', top: topMode, left: 'tabs' } },
        { name: 'Back', w: W, h: H, modes: { bottom: 'slots', right: 'tabs', top: topMode, left: 'tabs' } },
        { name: 'Left', w: D, h: H, modes: { bottom: 'slots', right: 'slots', top: topMode, left: 'slots' } },
        { name: 'Right', w: D, h: H, modes: { bottom: 'slots', right: 'slots', top: topMode, left: 'slots' } },
      ];
      if (includeLid) {
        panelDefs.push({ name: 'Lid', w: W, h: D, modes: { bottom: 'tabs', right: 'tabs', top: 'tabs', left: 'tabs' } });
      }

      const entities = [];
      const cutList = [];
      let totalReliefs = 0;

      let colX = 0;
      let rowY = 0;
      let rowMaxH = 0;
      let maxW = 0;
      panelDefs.forEach((def, idx) => {
        if (idx === 3) {
          colX = 0;
          rowY += rowMaxH + gap + T * 2;
          rowMaxH = 0;
        }
        const res = buildFingerPanel(def.w, def.h, T, fw, clr, def.modes, bitD);
        totalReliefs += res.reliefs.length;
        const offsetX = colX + T;
        const offsetY = rowY + T;
        entities.push({
          type: 'polyline',
          layer: 'CUT_OUTSIDE',
          closed: true,
          points: translatePoly(res.points, offsetX, offsetY),
        });
        cutList.push({
          item: `${def.name} Panel`,
          qty: 1,
          dims: `${fmt(def.w, units)} × ${fmt(def.h, units)} × ${fmt(T, units)}`,
          layer: 'CUT_OUTSIDE',
          notes: `${res.reliefs.length} dogbone reliefs`,
        });
        colX += def.w + gap + T * 2;
        rowMaxH = Math.max(rowMaxH, def.h);
        maxW = Math.max(maxW, colX);
      });

      const totalHeight = rowY + rowMaxH + T * 2;
      assertFiniteDimensions(maxW, totalHeight, 'Dogbone finger box');

      return {
        id: this.id,
        title: this.name,
        units,
        width: maxW,
        height: totalHeight,
        entities,
        cutList: [
          ...cutList,
          { item: 'Total Dogbone Corner Reliefs', qty: totalReliefs, dims: `Ø ${fmt(bitD, units)} bit`, layer: 'CUT_OUTSIDE', notes: 'Applied to all internal corners' },
        ],
      };
    },
  },
  {
    id: 'cross-lap-divider',
    name: 'Slotted Cross-Lap Divider / Table Base',
    description: 'Interlocking slotted legs or drawer dividers with dogbone reliefs at every half-lap slot bottom.',
    params: [
      { key: 'panelWidth', label: 'Panel Width', defaultIn: 18, defaultMm: 450, min: 4 },
      { key: 'panelHeight', label: 'Panel Height', defaultIn: 14, defaultMm: 350, min: 3 },
      { key: 'slotCount', label: 'Slots per Panel', defaultIn: 2, defaultMm: 2, min: 1, max: PARAMETRIC_LIMITS.MAX_SLOTS, integer: true },
      { key: 'thickness', label: 'Material Thickness', defaultIn: 0.75, defaultMm: 18, min: 0.1 },
      { key: 'clearance', label: 'Fit Clearance', defaultIn: 0.015, defaultMm: 0.35, min: 0 },
      { key: 'bitDiameter', label: 'Bit Diameter', defaultIn: 0.25, defaultMm: 6.35, min: 0.0625 },
    ],
    generate(values, units = 'mm') {
      const W = num(values.panelWidth, convert(18, units), convert(4, units));
      const H = num(values.panelHeight, convert(14, units), convert(3, units));
      const slots = Math.max(1, Math.round(num(values.slotCount, 2, 1)));
      assertBound(slots, PARAMETRIC_LIMITS.MAX_SLOTS, 'Slots per panel');
      const T = num(values.thickness, convert(0.75, units), convert(0.1, units));
      const clr = num(values.clearance, convert(0.015, units), 0);
      const bitD = num(values.bitDiameter, convert(0.25, units), 0.01);
      const slotW = T + clr;
      const pitch = W / (slots + 1);
      const minGapBetweenSlots = Math.max(bitD, T * 0.25);
      if (pitch - slotW < minGapBetweenSlots) {
        throw new Error(
          `Slots overlap or leave too little wall (${fmt(pitch - slotW, units)} < ${fmt(minGapBetweenSlots, units)} minimum between ${slots} slots across ${fmt(W, units)}). Reduce slot count or increase panel width.`,
        );
      }
      const slotDepth = H / 2;
      const gap = Math.max(convert(1, units), bitD * 4);

      const makeSlottedPanel = (fromTop) => {
        const pts = [];
        if (fromTop) {
          pts.push([0, 0], [W, 0], [W, H]);
          for (let i = slots - 1; i >= 0; i--) {
            const cx = ((i + 1) * W) / (slots + 1);
            pts.push([cx + slotW / 2, H]);
            pts.push([cx + slotW / 2, H - slotDepth]);
            pts.push([cx - slotW / 2, H - slotDepth]);
            pts.push([cx - slotW / 2, H]);
          }
          pts.push([0, H]);
        } else {
          pts.push([0, 0]);
          for (let i = 0; i < slots; i++) {
            const cx = ((i + 1) * W) / (slots + 1);
            pts.push([cx - slotW / 2, 0]);
            pts.push([cx - slotW / 2, slotDepth]);
            pts.push([cx + slotW / 2, slotDepth]);
            pts.push([cx + slotW / 2, 0]);
          }
          pts.push([W, 0], [W, H], [0, H]);
        }
        return applyDogbones(pts, bitD);
      };

      const panelA = makeSlottedPanel(true);
      const panelB = makeSlottedPanel(false);
      const entities = [
        { type: 'polyline', layer: 'CUT_OUTSIDE', closed: true, points: panelA.points },
        { type: 'polyline', layer: 'CUT_OUTSIDE', closed: true, points: translatePoly(panelB.points, 0, H + gap) },
      ];

      const totalHeight = H * 2 + gap;
      assertFiniteDimensions(W, totalHeight, 'Cross-lap divider');

      return {
        id: this.id,
        title: this.name,
        units,
        width: W,
        height: totalHeight,
        entities,
        cutList: [
          { item: 'Top-Slotted Panel', qty: 1, dims: `${fmt(W, units)} × ${fmt(H, units)}`, layer: 'CUT_OUTSIDE', notes: `${slots} slot(s), ${panelA.reliefs.length} dogbones` },
          { item: 'Bottom-Slotted Panel', qty: 1, dims: `${fmt(W, units)} × ${fmt(H, units)}`, layer: 'CUT_OUTSIDE', notes: `${slots} slot(s), ${panelB.reliefs.length} dogbones` },
        ],
      };
    },
  },
]);

export function getTemplate(id) {
  return TEMPLATES.find((t) => t.id === id) ?? TEMPLATES[0];
}
