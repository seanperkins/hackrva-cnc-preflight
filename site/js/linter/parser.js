import { toMm } from './machines.js';

const WORD_RE = /([A-Za-z])\s*([+-]?(?:\d+\.?\d*|\.\d+))/g;
const LINE_NUM_RE = /^N\d+\s*/i;
const DEFAULT_RAPID_MM_MIN = 10000;

export function normalizeCode(letter, rawNum) {
  const num = Number(rawNum);
  if (!Number.isFinite(num)) return `${letter}${rawNum}`;
  if (Math.abs(num - Math.round(num)) < 1e-9) {
    return `${letter}${Math.round(num)}`;
  }
  return `${letter}${String(num)}`;
}

export function stripComments(rawLine) {
  let out = '';
  let depth = 0;
  for (let i = 0; i < rawLine.length; i++) {
    const ch = rawLine[i];
    if (ch === ';' && depth === 0) break;
    if (ch === '(') {
      depth++;
      continue;
    }
    if (ch === ')') {
      if (depth > 0) depth--;
      continue;
    }
    if (depth === 0) out += ch;
  }
  return out.trim();
}

function parseWords(text) {
  const cleaned = text.replace(LINE_NUM_RE, '');
  const words = [];
  WORD_RE.lastIndex = 0;
  let match;
  while ((match = WORD_RE.exec(cleaned)) !== null) {
    words.push({
      letter: match[1].toUpperCase(),
      rawValue: match[2],
      value: Number(match[2]),
    });
  }
  return words;
}

function dist3D(a, b) {
  return Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
}

const PLANE_AXES = Object.freeze({
  XY: { u: 'x', v: 'y', w: 'z', offU: 'i', offV: 'j', label: 'I/J' },
  XZ: { u: 'z', v: 'x', w: 'y', offU: 'k', offV: 'i', label: 'I/K' },
  YZ: { u: 'y', v: 'z', w: 'x', offU: 'j', offV: 'k', label: 'J/K' },
});

function buildArc({ from, to, plane, arcOffsetsMm, rMm, clockwise, arcDistanceMode, units, line }) {
  const spec = PLANE_AXES[plane] ?? PLANE_AXES.XY;
  const offUMm = arcOffsetsMm[spec.offU] ?? null;
  const offVMm = arcOffsetsMm[spec.offV] ?? null;
  const hasOffsets = offUMm !== null || offVMm !== null;
  const hasR = rMm !== null;

  if (!hasOffsets && !hasR) {
    return {
      error: {
        line,
        reason: 'missing-params',
        message: `Arc move (G2/G3 in ${plane} plane) is missing ${spec.label} center offsets or an R radius.`,
      },
      points: [[from.x, from.y, from.z], [to.x, to.y, to.z]],
      lengthMm: dist3D(from, to),
    };
  }

  const fu = from[spec.u];
  const fv = from[spec.v];
  const fw = from[spec.w];
  const tu = to[spec.u];
  const tv = to[spec.v];
  const tw = to[spec.w];

  let cu;
  let cv;
  let radius;
  const tol = Math.max(0.05, toMm(0.002, units));

  if (hasR) {
    const du = tu - fu;
    const dv = tv - fv;
    const chord = Math.hypot(du, dv);
    const absR = Math.abs(rMm);

    if (chord < 1e-6) {
      return {
        error: {
          line,
          reason: 'zero-chord-r',
          message: `Full-circle arcs in ${plane} plane cannot use R notation; specify ${spec.label} center offsets.`,
        },
        points: [[from.x, from.y, from.z], [to.x, to.y, to.z]],
        lengthMm: 0,
      };
    }

    if (absR + tol < chord / 2) {
      return {
        error: {
          line,
          reason: 'impossible-radius',
          message: `Arc radius (${absR.toFixed(3)} mm) is smaller than half the chord (${(chord / 2).toFixed(3)} mm).`,
        },
        points: [[from.x, from.y, from.z], [to.x, to.y, to.z]],
        lengthMm: dist3D(from, to),
      };
    }

    const clampedR = Math.max(absR, chord / 2);
    const h = Math.sqrt(Math.max(0, clampedR * clampedR - (chord * chord) / 4));
    const mu = (fu + tu) / 2;
    const mv = (fv + tv) / 2;
    const perpU = -dv / chord;
    const perpV = du / chord;

    const ccwSign = clockwise ? -1 : 1;
    const side = rMm >= 0 ? ccwSign : -ccwSign;
    cu = mu + side * h * perpU;
    cv = mv + side * h * perpV;
    radius = clampedR;
  } else {
    const iu = offUMm ?? 0;
    const iv = offVMm ?? 0;
    if (arcDistanceMode === 'absolute') {
      cu = iu;
      cv = iv;
    } else {
      cu = fu + iu;
      cv = fv + iv;
    }
    const rStart = Math.hypot(fu - cu, fv - cv);
    const rEnd = Math.hypot(tu - cu, tv - cv);
    if (rStart < 1e-6) {
      return {
        error: {
          line,
          reason: 'zero-radius',
          message: `Arc radius is zero; check ${spec.label} center offsets.`,
        },
        points: [[from.x, from.y, from.z], [to.x, to.y, to.z]],
        lengthMm: dist3D(from, to),
      };
    }
    if (Math.abs(rStart - rEnd) > Math.max(tol, rStart * 0.02)) {
      return {
        error: {
          line,
          reason: 'radius-mismatch',
          message: `Arc start radius (${rStart.toFixed(3)} mm) does not match end radius (${rEnd.toFixed(3)} mm).`,
        },
        points: [[from.x, from.y, from.z], [to.x, to.y, to.z]],
        lengthMm: dist3D(from, to),
      };
    }
    radius = (rStart + rEnd) / 2;
  }

  const a0 = Math.atan2(fv - cv, fu - cu);
  const a1 = Math.atan2(tv - cv, tu - cu);
  let sweep;
  const isFullCircle = Math.hypot(tu - fu, tv - fv) < 1e-5;
  if (isFullCircle) {
    sweep = clockwise ? -Math.PI * 2 : Math.PI * 2;
  } else if (clockwise) {
    sweep = a1 - a0;
    if (sweep >= 0) sweep -= Math.PI * 2;
  } else {
    sweep = a1 - a0;
    if (sweep <= 0) sweep += Math.PI * 2;
  }

  const steps = Math.max(8, Math.min(72, Math.ceil((Math.abs(sweep) * radius) / 2)));
  const points = [];
  for (let s = 0; s <= steps; s++) {
    const t = s / steps;
    const angle = a0 + sweep * t;
    const pt = {
      [spec.u]: cu + radius * Math.cos(angle),
      [spec.v]: cv + radius * Math.sin(angle),
      [spec.w]: fw + (tw - fw) * t,
    };
    points.push([pt.x, pt.y, pt.z]);
  }
  const arcLen = Math.abs(sweep) * radius;
  const dw = tw - fw;
  const extrema = [[from.x, from.y, from.z], [to.x, to.y, to.z]];
  const stepDir = sweep >= 0 ? 1 : -1;
  for (const baseAngle of [0, Math.PI / 2, Math.PI, (3 * Math.PI) / 2]) {
    let delta = baseAngle - a0;
    if (stepDir > 0) {
      while (delta < 0) delta += Math.PI * 2;
      while (delta >= Math.PI * 2) delta -= Math.PI * 2;
      if (delta <= sweep) {
        const t = sweep === 0 ? 0 : delta / sweep;
        const pt = {
          [spec.u]: cu + radius * Math.cos(baseAngle),
          [spec.v]: cv + radius * Math.sin(baseAngle),
          [spec.w]: fw + dw * t,
        };
        extrema.push([pt.x, pt.y, pt.z]);
      }
    } else {
      while (delta > 0) delta -= Math.PI * 2;
      while (delta <= -Math.PI * 2) delta += Math.PI * 2;
      if (delta >= sweep) {
        const t = sweep === 0 ? 0 : delta / sweep;
        const pt = {
          [spec.u]: cu + radius * Math.cos(baseAngle),
          [spec.v]: cv + radius * Math.sin(baseAngle),
          [spec.w]: fw + dw * t,
        };
        extrema.push([pt.x, pt.y, pt.z]);
      }
    }
  }
  return {
    error: null,
    points,
    extrema,
    lengthMm: Math.hypot(arcLen, dw),
  };
}

function emptyBounds() {
  return {
    minX: Infinity,
    maxX: -Infinity,
    minY: Infinity,
    maxY: -Infinity,
    minZ: Infinity,
    maxZ: -Infinity,
  };
}

function expandBounds(bounds, x, y, z) {
  if (x < bounds.minX) bounds.minX = x;
  if (x > bounds.maxX) bounds.maxX = x;
  if (y < bounds.minY) bounds.minY = y;
  if (y > bounds.maxY) bounds.maxY = y;
  if (z < bounds.minZ) bounds.minZ = z;
  if (z > bounds.maxZ) bounds.maxZ = z;
}

function finalizeBounds(b) {
  if (!Number.isFinite(b.minX)) return null;
  return b;
}

export function parseGcode(source, options = {}) {
  const defaultUnits = options.defaultUnits === 'inch' ? 'inch' : 'mm';
  const rapidRateMmMin = options.rapidRateMmMin > 0 ? options.rapidRateMmMin : DEFAULT_RAPID_MM_MIN;
  const lines = String(source ?? '').split(/\r?\n/);

  const state = {
    units: null,
    distanceMode: 'absolute',
    arcDistanceMode: 'incremental',
    plane: 'XY',
    workOffset: 'G54',
    motionMode: null,
    feedMmMin: null,
    rpm: null,
    spindleOn: false,
    tool: null,
    pos: { x: 0, y: 0, z: 0 },
  };

  const moves = [];
  const codes = [];
  const arcErrors = [];
  const toolChanges = [];
  const spindleEvents = [];
  const programEndLines = [];
  const workOffsets = new Set();
  const bounds = emptyBounds();
  const cutBounds = emptyBounds();

  let hasUnits = false;
  let hasMoved = false;
  let cutDistanceMm = 0;
  let rapidDistanceMm = 0;
  let estimatedMinutes = 0;

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    const stripped = stripComments(lines[i]);
    if (!stripped) continue;

    const words = parseWords(stripped);
    if (!words.length) continue;

    let axisUpdates = {};
    let arcUpdates = {};
    let sawToolChange = false;
    let sawToolNumber = null;

    // Resolve block units before converting dimensional words so F/X/Y/Z/I/J/K/R
    // behave identically regardless of where G20/G21 appears on the line.
    for (const w of words) {
      if (w.letter === 'G') {
        const code = normalizeCode('G', w.value);
        if (code === 'G20') {
          state.units = 'inch';
          hasUnits = true;
        } else if (code === 'G21') {
          state.units = 'mm';
          hasUnits = true;
        }
      }
    }
    const activeUnits = state.units ?? defaultUnits;

    for (const w of words) {
      if (w.letter === 'G') {
        const code = normalizeCode('G', w.value);
        codes.push({ line: lineNum, code, letter: 'G', value: w.value });
        if (code === 'G90') {
          state.distanceMode = 'absolute';
        } else if (code === 'G91') {
          state.distanceMode = 'incremental';
        } else if (code === 'G90.1') {
          state.arcDistanceMode = 'absolute';
        } else if (code === 'G91.1') {
          state.arcDistanceMode = 'incremental';
        } else if (code === 'G17') {
          state.plane = 'XY';
        } else if (code === 'G18') {
          state.plane = 'XZ';
        } else if (code === 'G19') {
          state.plane = 'YZ';
        } else if (w.value >= 54 && w.value <= 59.9) {
          state.workOffset = code;
          workOffsets.add(code);
        } else if (code === 'G0' || code === 'G1' || code === 'G2' || code === 'G3') {
          state.motionMode = code;
        }
      } else if (w.letter === 'M') {
        const code = normalizeCode('M', w.value);
        codes.push({ line: lineNum, code, letter: 'M', value: w.value });
        if (code === 'M3' || code === 'M4') {
          state.spindleOn = true;
          spindleEvents.push({ line: lineNum, code, rpm: state.rpm, on: true });
        } else if (code === 'M5') {
          state.spindleOn = false;
          spindleEvents.push({ line: lineNum, code, rpm: state.rpm, on: false });
        } else if (code === 'M6') {
          sawToolChange = true;
        } else if (code === 'M2' || code === 'M30') {
          programEndLines.push({ line: lineNum, code });
        }
      } else if (w.letter === 'F') {
        state.feedMmMin = toMm(w.value, activeUnits);
      } else if (w.letter === 'S') {
        state.rpm = w.value;
        if (state.spindleOn) {
          spindleEvents.push({ line: lineNum, code: 'S', rpm: state.rpm, on: true });
        }
      } else if (w.letter === 'T') {
        sawToolNumber = Math.round(w.value);
        state.tool = sawToolNumber;
      } else if (w.letter === 'X' || w.letter === 'Y' || w.letter === 'Z') {
        axisUpdates[w.letter.toLowerCase()] = w.value;
      } else if (w.letter === 'I' || w.letter === 'J' || w.letter === 'K' || w.letter === 'R') {
        arcUpdates[w.letter.toLowerCase()] = w.value;
      }
    }

    if (sawToolChange) {
      toolChanges.push({
        line: lineNum,
        tool: sawToolNumber ?? state.tool,
        zMm: state.pos.z,
        spindleOn: state.spindleOn,
        hasMoved,
        units: activeUnits,
      });
    }

    const hasAxis = 'x' in axisUpdates || 'y' in axisUpdates || 'z' in axisUpdates;
    const hasArcParam = 'i' in arcUpdates || 'j' in arcUpdates || 'k' in arcUpdates || 'r' in arcUpdates;
    const isModalArc = (state.motionMode === 'G2' || state.motionMode === 'G3') && hasArcParam;
    const shouldMove = hasAxis || isModalArc;

    if (shouldMove && state.motionMode) {
      const from = { ...state.pos };
      const to = { ...state.pos };

      for (const axis of ['x', 'y', 'z']) {
        if (axis in axisUpdates) {
          const valMm = toMm(axisUpdates[axis], activeUnits);
          to[axis] = state.distanceMode === 'incremental' ? from[axis] + valMm : valMm;
        }
      }

      const type = state.motionMode;
      let points = [[from.x, from.y, from.z], [to.x, to.y, to.z]];
      let boundsPts = points;
      let lengthMm = dist3D(from, to);

      if (type === 'G2' || type === 'G3') {
        const arcOffsetsMm = {
          i: 'i' in arcUpdates ? toMm(arcUpdates.i, activeUnits) : null,
          j: 'j' in arcUpdates ? toMm(arcUpdates.j, activeUnits) : null,
          k: 'k' in arcUpdates ? toMm(arcUpdates.k, activeUnits) : null,
        };
        const arc = buildArc({
          from,
          to,
          plane: state.plane,
          arcOffsetsMm,
          rMm: 'r' in arcUpdates ? toMm(arcUpdates.r, activeUnits) : null,
          clockwise: type === 'G2',
          arcDistanceMode: state.arcDistanceMode,
          units: activeUnits,
          line: lineNum,
        });
        points = arc.points;
        if (arc.extrema) boundsPts = points.concat(arc.extrema);
        lengthMm = arc.lengthMm;
        if (arc.error) {
          arcErrors.push({ ...arc.error, moveIndex: moves.length });
        }
      }

      let moveMinZ = Math.min(from.z, to.z);
      for (const [px, py, pz] of boundsPts) {
        expandBounds(bounds, px, py, pz);
        if (type !== 'G0') expandBounds(cutBounds, px, py, pz);
        if (pz < moveMinZ) moveMinZ = pz;
      }

      const move = {
        line: lineNum,
        type,
        from,
        to,
        minZ: moveMinZ,
        points,
        lengthMm,
        feedMmMin: state.feedMmMin,
        spindleOn: state.spindleOn,
        units: activeUnits,
      };
      moves.push(move);
      state.pos = to;
      hasMoved = true;

      if (type === 'G0') {
        rapidDistanceMm += lengthMm;
        estimatedMinutes += lengthMm / rapidRateMmMin;
      } else {
        cutDistanceMm += lengthMm;
        const rate = state.feedMmMin > 0 ? state.feedMmMin : 1000;
        estimatedMinutes += lengthMm / rate;
      }
    }
  }

  return {
    moves,
    codes,
    arcErrors,
    toolChanges,
    spindleEvents,
    programEndLines,
    workOffsets: Array.from(workOffsets),
    hasUnits,
    detectedUnits: state.units ?? defaultUnits,
    bounds: finalizeBounds(bounds),
    cutBounds: finalizeBounds(cutBounds),
    cutDistanceMm,
    rapidDistanceMm,
    estimatedMinutes,
    totalLines: lines.length,
    finalSpindleOn: state.spindleOn,
  };
}
