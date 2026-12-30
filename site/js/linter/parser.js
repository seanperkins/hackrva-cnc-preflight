import { toMm } from './machines.js';

const WORD_RE = /([A-Za-z])\s*([+-]?(?:\d+\.?\d*|\.\d+)(?:\s*[eE]\s*[+-]?\d+)?)/g;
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

const UNMODELED_CODES = new Set([
  'G65', 'G81', 'G82', 'G83', 'G84', 'G85', 'G86', 'G87', 'G88', 'G89', 'M98', 'M99',
]);

const UNMODELED_MODES = Object.freeze({
  G51: 'scaling',
  G68: 'coordinate rotation',
  G93: 'inverse-time feed',
  G95: 'units-per-revolution feed',
});

const NON_MODAL_AXIS_CODES = new Set([
  'G10', 'G28', 'G28.1', 'G30', 'G30.1', 'G52', 'G53', 'G92', 'G92.1', 'G92.2', 'G92.3',
]);
const FRAME_SHIFT_CODES = new Set(['G10', 'G52', 'G92', 'G92.1', 'G92.2', 'G92.3']);
const NON_MODAL_FAMILY_RE = /^G(?:10|28|30|52|53|92)\./;
const WORK_OFFSET_CODES = new Set([
  'G54', 'G55', 'G56', 'G57', 'G58', 'G59', 'G59.1', 'G59.2', 'G59.3',
]);
const DEFAULT_WORK_OFFSET = 'G54';
const AXES = Object.freeze(['x', 'y', 'z']);
const MAX_EXTENDED_WORK_OFFSET = 300;
const UNHANDLED_AXIS_LETTERS = new Set(['A', 'B', 'C', 'U', 'V', 'W', 'E']);

export function stripCommentsWithErrors(rawLine) {
  let out = '';
  let inParen = false;
  let error = null;
  for (let i = 0; i < rawLine.length; i++) {
    const ch = rawLine[i];
    if (ch === ';' && !inParen) break;
    if (ch === '(') {
      if (inParen) {
        error = { reason: 'nested-paren', message: 'Nested "(" inside inline comment is ambiguous across CNC controllers (GRBL closes on the first ")").' };
      }
      inParen = true;
      continue;
    }
    if (ch === ')') {
      if (!inParen && !error) {
        error = { reason: 'unmatched-paren', message: 'Unmatched ")" outside inline comment.' };
      }
      inParen = false;
      continue;
    }
    if (!inParen) out += ch;
  }
  if (inParen && !error) {
    error = { reason: 'unclosed-paren', message: 'Unclosed "(" inline comment.' };
  }
  return { text: out.trim(), error };
}

function parseWords(text) {
  const cleaned = text.replace(LINE_NUM_RE, '');
  const words = [];
  const unknownTokens = [];
  const overflowTokens = [];
  const scientificTokens = [];
  WORD_RE.lastIndex = 0;
  let cursor = 0;
  let match;
  while ((match = WORD_RE.exec(cleaned)) !== null) {
    const gap = cleaned.slice(cursor, match.index).trim();
    if (gap) unknownTokens.push(gap);
    if (/[eE]/.test(match[2])) {
      scientificTokens.push(`${match[1].toUpperCase()}${match[2]}`);
    } else {
      const value = Number(match[2]);
      if (!Number.isFinite(value)) {
        overflowTokens.push(`${match[1].toUpperCase()}${match[2].slice(0, 16)}…`);
      } else {
        words.push({
          letter: match[1].toUpperCase(),
          value,
        });
      }
    }
    cursor = WORD_RE.lastIndex;
  }
  const trailing = cleaned.slice(cursor).trim();
  if (trailing) unknownTokens.push(trailing);
  return { words, unknownTokens, overflowTokens, scientificTokens };
}

function dist3D(a, b) {
  return Math.hypot(b.x - a.x, b.y - a.y, b.z - a.z);
}

const PLANE_AXES = Object.freeze({
  XY: { u: 'x', v: 'y', w: 'z', offU: 'i', offV: 'j', label: 'I/J' },
  XZ: { u: 'z', v: 'x', w: 'y', offU: 'k', offV: 'i', label: 'I/K' },
  YZ: { u: 'y', v: 'z', w: 'x', offU: 'j', offV: 'k', label: 'J/K' },
});

function angleInSweep(baseAngle, a0, sweep) {
  const dir = sweep >= 0 ? 1 : -1;
  let delta = (baseAngle - a0) * dir;
  while (delta < 0) delta += Math.PI * 2;
  while (delta >= Math.PI * 2) delta -= Math.PI * 2;
  return delta <= Math.abs(sweep) ? delta * dir : null;
}

function buildArc({ from, to, plane, arcOffsetsMm, rMm, clockwise, arcDistanceMode, units, line }) {
  const spec = PLANE_AXES[plane] ?? PLANE_AXES.XY;
  const offUMm = arcOffsetsMm[spec.offU] ?? null;
  const offVMm = arcOffsetsMm[spec.offV] ?? null;
  const hasOffsets = offUMm !== null || offVMm !== null;
  const hasAnyOffset = arcOffsetsMm.i !== null || arcOffsetsMm.j !== null || arcOffsetsMm.k !== null;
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

  if (hasR && hasAnyOffset) {
    return {
      error: {
        line,
        reason: 'conflicting-params',
        message: `Arc move (G2/G3 in ${plane} plane) cannot specify both R radius and I/J/K center offsets.`,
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

    if (absR < 1e-6) {
      return {
        error: {
          line,
          reason: 'zero-radius',
          message: `Arc R radius must be non-zero in ${plane} plane.`,
        },
        points: [[from.x, from.y, from.z], [to.x, to.y, to.z]],
        lengthMm: dist3D(from, to),
      };
    }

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
  const lengthMm = Math.hypot(arcLen, dw);
  const extrema = [[from.x, from.y, from.z], [to.x, to.y, to.z]];
  const stepDir = sweep >= 0 ? 1 : -1;
  for (const baseAngle of [0, Math.PI / 2, Math.PI, (3 * Math.PI) / 2]) {
    const delta = angleInSweep(baseAngle, a0, sweep);
    if (delta !== null) {
      const t = sweep === 0 ? 0 : delta / sweep;
      const pt = {
        [spec.u]: cu + radius * Math.cos(baseAngle),
        [spec.v]: cv + radius * Math.sin(baseAngle),
        [spec.w]: fw + dw * t,
      };
      extrema.push([pt.x, pt.y, pt.z]);
    }
  }
  let maxDownwardRatio = 0;
  if (lengthMm > 1e-9 && Math.abs(sweep) > 1e-9) {
    if (plane === 'XY') {
      maxDownwardRatio = dw < 0 ? Math.abs(dw) / lengthMm : 0;
    } else {
      const lenPerRad = lengthMm / Math.abs(sweep);
      const tangentAt = (theta) => (plane === 'XZ'
        ? (radius * stepDir * Math.sin(theta)) / lenPerRad
        : (-radius * stepDir * Math.cos(theta)) / lenPerRad);
      maxDownwardRatio = Math.max(0, tangentAt(a0), tangentAt(a0 + sweep));
      const peakAngle = plane === 'XZ'
        ? (stepDir > 0 ? Math.PI / 2 : (3 * Math.PI) / 2)
        : (stepDir > 0 ? Math.PI : 0);
      if (isFullCircle || angleInSweep(peakAngle, a0, sweep) !== null) {
        maxDownwardRatio = Math.max(maxDownwardRatio, radius / lenPerRad);
      }
    }
  }
  return {
    error: null,
    points,
    extrema,
    maxDownwardRatio,
    lengthMm,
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
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return;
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
  const opts = options && typeof options === 'object' ? options : {};
  const defaultUnits = opts.defaultUnits === 'inch' ? 'inch' : 'mm';
  const rapidRateMmMin = opts.rapidRateMmMin > 0 ? opts.rapidRateMmMin : DEFAULT_RAPID_MM_MIN;
  const lines = String(source ?? '').split(/\r\n|\r|\n/);

  const state = {
    units: null,
    distanceMode: 'absolute',
    arcDistanceMode: 'incremental',
    plane: 'XY',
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
  const parseErrors = [];
  const toolChanges = [];
  const spindleEvents = [];
  const programEndLines = [];
  const machineRapids = [];
  const workOffsets = new Set();
  const unknownAxes = new Set();
  const bounds = emptyBounds();
  const cutBounds = emptyBounds();

  let hasUnits = false;
  let hasMoved = false;
  let cutDistanceMm = 0;
  let rapidDistanceMm = 0;
  let estimatedMinutes = 0;

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    const { text: stripped, error: commentErr } = stripCommentsWithErrors(lines[i]);
    if (commentErr) {
      parseErrors.push({ line: lineNum, ...commentErr });
    }
    if (!stripped || stripped === '%') continue;

    if (/[#\[\]=]/.test(stripped)) {
      parseErrors.push({
        line: lineNum,
        reason: 'macro-syntax',
        message: `Macro/expression syntax cannot be statically safety-checked: "${stripped}".`,
      });
      continue;
    }

    const { words, unknownTokens, overflowTokens, scientificTokens } = parseWords(stripped);
    if (unknownTokens.length > 0) {
      parseErrors.push({
        line: lineNum,
        reason: 'unknown-token',
        message: `Unrecognized G-code token(s): ${unknownTokens.join(' ')}.`,
      });
    }
    if (scientificTokens.length > 0) {
      parseErrors.push({
        line: lineNum,
        reason: 'scientific-notation',
        message: `Scientific notation is not supported by CNC controllers: ${scientificTokens.join(' ')}.`,
      });
    }
    if (overflowTokens.length > 0) {
      parseErrors.push({
        line: lineNum,
        reason: 'numeric-overflow',
        message: `Numeric value out of finite range: ${overflowTokens.join(' ')}.`,
      });
    }
    if (!words.length) continue;

    let axisUpdates = {};
    let arcUpdates = {};
    let sawToolChange = false;
    let sawToolNumber = null;
    let sawUnmodeledCode = false;
    const nonModalCodes = [];
    const blockWorkOffsets = [];
    const pWords = [];
    const lWords = [];
    let sawFeedWord = false;
    let sawSpeedWord = false;
    let blockUnitsCode = null;
    let blockDistanceCode = null;
    let blockArcDistanceCode = null;
    let blockPlaneCode = null;
    let blockMotionCode = null;
    let blockSpindleCode = null;

    const recordModalGroup = (prev, code, groupName) => {
      if (prev && prev !== code) {
        parseErrors.push({
          line: lineNum,
          reason: 'conflicting-modal',
          message: `Conflicting ${groupName} commands (${prev} and ${code}) in the same block.`,
        });
      }
      return code;
    };

    // Resolve block units, S spindle speed, and spindle M3/M4/M5 before
    // dimensional/spindle events so word order within a block cannot hide errors.
    for (const w of words) {
      if (w.letter === 'G') {
        const code = normalizeCode('G', w.value);
        if (code === 'G20' || code === 'G21') {
          blockUnitsCode = recordModalGroup(blockUnitsCode, code, 'units');
          state.units = code === 'G20' ? 'inch' : 'mm';
          hasUnits = true;
        }
      } else if (w.letter === 'M') {
        const code = normalizeCode('M', w.value);
        if (code === 'M3' || code === 'M4' || code === 'M5') {
          blockSpindleCode = recordModalGroup(blockSpindleCode, code, 'spindle');
        }
      } else if (w.letter === 'S') {
        if (sawSpeedWord) {
          parseErrors.push({
            line: lineNum,
            reason: 'duplicate-word',
            message: 'Duplicate "S" spindle speed word in the same block.',
          });
        }
        sawSpeedWord = true;
        state.rpm = w.value;
      } else if (w.letter === 'O') {
        parseErrors.push({
          line: lineNum,
          reason: 'subroutine',
          message: `Program/subroutine O-code (${normalizeCode('O', w.value)}) cannot be statically verified.`,
        });
      }
    }
    const activeUnits = state.units ?? defaultUnits;

    for (const w of words) {
      if (w.letter === 'G') {
        const code = normalizeCode('G', w.value);
        codes.push({ line: lineNum, code });
        if (UNMODELED_CODES.has(code)) {
          sawUnmodeledCode = true;
          parseErrors.push({
            line: lineNum,
            reason: 'unmodeled-code',
            message: `${code} is not statically simulated (canned cycle or macro call) — verify manually or expand to G0/G1 moves.`,
          });
        }
        if (NON_MODAL_AXIS_CODES.has(code)) {
          nonModalCodes.push(code);
        } else if (NON_MODAL_FAMILY_RE.test(code) || (w.value > 54 && w.value < 60 && code !== 'G54.1' && !WORK_OFFSET_CODES.has(code))) {
          sawUnmodeledCode = true;
          parseErrors.push({
            line: lineNum,
            reason: 'unmodeled-code',
            message: `${code} is not a recognized G-code and cannot be statically verified.`,
          });
        }
        if (Object.hasOwn(UNMODELED_MODES, code)) {
          parseErrors.push({
            line: lineNum,
            reason: 'unmodeled-mode',
            message: `${code} (${UNMODELED_MODES[code]}) changes how later moves are interpreted and is not statically simulated.`,
          });
        }
        if (code === 'G90' || code === 'G91') {
          blockDistanceCode = recordModalGroup(blockDistanceCode, code, 'distance mode');
          state.distanceMode = code === 'G90' ? 'absolute' : 'incremental';
        } else if (code === 'G90.1' || code === 'G91.1') {
          blockArcDistanceCode = recordModalGroup(blockArcDistanceCode, code, 'arc distance mode');
          state.arcDistanceMode = code === 'G90.1' ? 'absolute' : 'incremental';
        } else if (code === 'G17' || code === 'G18' || code === 'G19') {
          blockPlaneCode = recordModalGroup(blockPlaneCode, code, 'plane');
          state.plane = code === 'G17' ? 'XY' : code === 'G18' ? 'XZ' : 'YZ';
        } else if (WORK_OFFSET_CODES.has(code) || code === 'G54.1') {
          blockWorkOffsets.push(code);
        } else if (code === 'G0' || code === 'G1' || code === 'G2' || code === 'G3') {
          blockMotionCode = recordModalGroup(blockMotionCode, code, 'motion mode');
          state.motionMode = code;
        }
      } else if (w.letter === 'M') {
        const code = normalizeCode('M', w.value);
        codes.push({ line: lineNum, code });
        if (UNMODELED_CODES.has(code)) {
          sawUnmodeledCode = true;
          parseErrors.push({
            line: lineNum,
            reason: 'unmodeled-code',
            message: `${code} subroutine call cannot be statically simulated.`,
          });
        }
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
        if (sawFeedWord) {
          parseErrors.push({
            line: lineNum,
            reason: 'duplicate-word',
            message: 'Duplicate "F" feedrate word in the same block.',
          });
        }
        sawFeedWord = true;
        const nextFeed = toMm(w.value, activeUnits);
        if (!Number.isFinite(nextFeed)) {
          parseErrors.push({
            line: lineNum,
            reason: 'numeric-overflow',
            message: `Feedrate F${w.value} overflows finite numeric range.`,
          });
        } else {
          state.feedMmMin = nextFeed;
        }
      } else if (w.letter === 'S') {
        if (state.spindleOn && !blockSpindleCode) {
          spindleEvents.push({ line: lineNum, code: 'S', rpm: state.rpm, on: true });
        }
      } else if (w.letter === 'P') {
        pWords.push(w.value);
      } else if (w.letter === 'L') {
        lWords.push(w.value);
      } else if (w.letter === 'T') {
        sawToolNumber = Math.round(w.value);
        state.tool = sawToolNumber;
      } else if (w.letter === 'X' || w.letter === 'Y' || w.letter === 'Z') {
        const axisKey = w.letter.toLowerCase();
        if (axisKey in axisUpdates) {
          parseErrors.push({
            line: lineNum,
            reason: 'duplicate-axis',
            message: `Duplicate axis word "${w.letter}" in the same block.`,
          });
        }
        axisUpdates[axisKey] = w.value;
      } else if (w.letter === 'I' || w.letter === 'J' || w.letter === 'K' || w.letter === 'R') {
        const arcKey = w.letter.toLowerCase();
        if (arcKey in arcUpdates) {
          parseErrors.push({
            line: lineNum,
            reason: 'duplicate-word',
            message: `Duplicate arc parameter "${w.letter}" in the same block.`,
          });
        }
        arcUpdates[arcKey] = w.value;
      } else if (UNHANDLED_AXIS_LETTERS.has(w.letter)) {
        parseErrors.push({
          line: lineNum,
          reason: 'unmodeled-axis',
          message: `Unhandled axis/word "${w.letter}${w.value}" cannot be statically verified on 3-axis CNC routers.`,
        });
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

    const selectorP = pWords.length === 1 ? pWords[0] : null;
    const selectorPValid = Number.isInteger(selectorP) && selectorP >= 1 && selectorP <= MAX_EXTENDED_WORK_OFFSET;
    for (const code of blockWorkOffsets) {
      const takesP = code === 'G54.1' || code === 'G59';
      if (code !== 'G54.1' && pWords.length === 0) {
        workOffsets.add(code);
      } else if (takesP && selectorPValid) {
        workOffsets.add(`${code} P${selectorP}`);
        if (code === 'G59') codes.push({ line: lineNum, code: 'G59 P' });
      } else {
        parseErrors.push({
          line: lineNum,
          reason: 'invalid-work-offset',
          message: takesP
            ? `${code} needs exactly one integer P word from 1 to ${MAX_EXTENDED_WORK_OFFSET} to select a work offset.`
            : `${code} does not take a P word, so the selected work offset is ambiguous.`,
        });
      }
    }

    const frameError = (message) => parseErrors.push({ line: lineNum, reason: 'coordinate-frame', message });
    const namedAxes = AXES.filter((axis) => axis in axisUpdates);
    const nonModalCode = nonModalCodes[0];
    const namesLateralAxis = 'x' in axisUpdates || 'y' in axisUpdates;
    let rapidWaypoint = false;
    let lateralMachineRapid = false;
    let homedAxes = [];

    if (nonModalCodes.length > 1) {
      frameError(`Multiple non-modal axis codes (${nonModalCodes.join(', ')}) in the same block cannot be statically verified.`);
    } else if (nonModalCode && hasArcParam) {
      frameError(`${nonModalCode} block carries I/J/K/R words, which cannot be statically verified.`);
    } else if (FRAME_SHIFT_CODES.has(nonModalCode)) {
      const shifted = namedAxes.some((axis) => axisUpdates[axis] !== 0);
      const setsMachineOrigin = nonModalCode === 'G10' && !(lWords.length === 1 && lWords[0] === 20);
      if (setsMachineOrigin) {
        frameError('G10 without a single L20 word writes a work offset in machine coordinates, so later moves cannot be checked against the stock setup.');
      } else if (shifted) {
        frameError(`${nonModalCode} with a non-zero axis value shifts the work coordinate frame, so later moves cannot be checked against the stock setup.`);
      } else if (hasMoved) {
        frameError(`${nonModalCode} after motion re-zeroes the work coordinate frame mid-program, so later moves cannot be checked against the stock setup.`);
      }
    } else if (nonModalCode === 'G53') {
      const cutting = hasAxis && state.motionMode !== null && state.motionMode !== 'G0';
      if (cutting) {
        frameError(`G53 machine-coordinate move in ${state.motionMode} feed mode cannot be checked against the stock setup.`);
      } else if (hasAxis && state.distanceMode === 'incremental') {
        frameError('G53 machine-coordinate move in G91 incremental mode cannot be statically verified.');
      } else if (axisUpdates.z < 0) {
        frameError('G53 move to a machine Z below 0 cannot be checked against the stock setup.');
      } else if (state.spindleOn && namesLateralAxis) {
        frameError('G53 machine-coordinate X/Y move with the spindle running cannot be checked against the stock setup.');
      } else {
        homedAxes = namedAxes;
        lateralMachineRapid = namesLateralAxis;
      }
    } else if (nonModalCode === 'G28.1' || nonModalCode === 'G30.1') {
      if (hasMoved || namedAxes.some((axis) => axisUpdates[axis] !== 0)) {
        frameError(`${nonModalCode} after motion or with a non-zero axis value stores or homes to a reference position that cannot be statically verified.`);
      }
    } else if (nonModalCode) {
      rapidWaypoint = namedAxes.some((axis) => state.distanceMode === 'absolute' || axisUpdates[axis] !== 0);
      homedAxes = namedAxes.length > 0 ? namedAxes : AXES;
      lateralMachineRapid = namedAxes.length === 0 || namesLateralAxis;
    } else if ((hasAxis || hasArcParam) && !state.motionMode && !sawUnmodeledCode) {
      parseErrors.push({
        line: lineNum,
        reason: 'missing-motion-mode',
        message: 'Axis or arc parameters specified without an active motion mode (G0/G1/G2/G3).',
      });
    }

    const type = rapidWaypoint ? 'G0' : state.motionMode;
    if (rapidWaypoint || (shouldMove && type && !sawUnmodeledCode && !nonModalCode)) {
      if (unknownAxes.size > 0) {
        const incrementalFromUnknown = state.distanceMode === 'incremental'
          && namedAxes.some((axis) => unknownAxes.has(axis) && axisUpdates[axis] !== 0);
        if (type !== 'G0' || incrementalFromUnknown) {
          parseErrors.push({
            line: lineNum,
            reason: 'unknown-position',
            message: `${type} move starts from an unknown ${Array.from(unknownAxes).join('/').toUpperCase()} position after a G28/G30/G53 machine move; re-establish it with an absolute G0 first.`,
          });
          unknownAxes.clear();
          continue;
        }
        if (unknownAxes.has('z')) state.pos = { ...state.pos, z: Math.max(state.pos.z, bounds.maxZ) };
        if (state.distanceMode === 'absolute') {
          for (const axis of namedAxes) unknownAxes.delete(axis);
        }
      }
      const from = { ...state.pos };
      const to = { ...state.pos };
      let coordOverflow = false;

      for (const axis of namedAxes) {
        const valMm = toMm(axisUpdates[axis], activeUnits);
        const target = state.distanceMode === 'incremental' ? from[axis] + valMm : valMm;
        if (!Number.isFinite(valMm) || !Number.isFinite(target)) {
          coordOverflow = true;
          parseErrors.push({
            line: lineNum,
            reason: 'numeric-overflow',
            message: `Axis ${axis.toUpperCase()} coordinate overflows finite numeric range.`,
          });
        } else {
          to[axis] = target;
        }
      }

      if (coordOverflow) continue;

      let points = [[from.x, from.y, from.z], [to.x, to.y, to.z]];
      let boundsPts = points;
      let lengthMm = dist3D(from, to);
      let maxDownwardRatio = (to.z - from.z) < 0 && lengthMm > 1e-9
        ? Math.abs(to.z - from.z) / lengthMm
        : 0;

      if (type === 'G2' || type === 'G3') {
        const arcOffsetsMm = {
          i: 'i' in arcUpdates ? toMm(arcUpdates.i, activeUnits) : null,
          j: 'j' in arcUpdates ? toMm(arcUpdates.j, activeUnits) : null,
          k: 'k' in arcUpdates ? toMm(arcUpdates.k, activeUnits) : null,
        };
        const rMm = 'r' in arcUpdates ? toMm(arcUpdates.r, activeUnits) : null;
        if (
          (arcOffsetsMm.i !== null && !Number.isFinite(arcOffsetsMm.i)) ||
          (arcOffsetsMm.j !== null && !Number.isFinite(arcOffsetsMm.j)) ||
          (arcOffsetsMm.k !== null && !Number.isFinite(arcOffsetsMm.k)) ||
          (rMm !== null && !Number.isFinite(rMm))
        ) {
          parseErrors.push({
            line: lineNum,
            reason: 'numeric-overflow',
            message: 'Arc parameter overflows finite numeric range.',
          });
          continue;
        }
        const arc = buildArc({
          from,
          to,
          plane: state.plane,
          arcOffsetsMm,
          rMm,
          clockwise: type === 'G2',
          arcDistanceMode: state.arcDistanceMode,
          units: activeUnits,
          line: lineNum,
        });
        points = arc.points;
        if (arc.extrema) boundsPts = points.concat(arc.extrema);
        if (typeof arc.maxDownwardRatio === 'number') maxDownwardRatio = arc.maxDownwardRatio;
        lengthMm = arc.lengthMm;
        if (arc.error) {
          arcErrors.push({ ...arc.error, moveIndex: moves.length });
        }
      }

      if (!Number.isFinite(lengthMm) || !Number.isFinite(maxDownwardRatio)) {
        parseErrors.push({
          line: lineNum,
          reason: 'numeric-overflow',
          message: 'Move distance overflows finite numeric range.',
        });
        continue;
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
        maxDownwardRatio,
        points,
        lengthMm,
        feedMmMin: state.feedMmMin,
        spindleOn: state.spindleOn,
        units: activeUnits,
      };
      moves.push(move);
      if (workOffsets.size === 0) workOffsets.add(DEFAULT_WORK_OFFSET);
      state.pos = to;
      hasMoved = true;

      if (type === 'G0') {
        const nextRapid = rapidDistanceMm + lengthMm;
        const nextEst = estimatedMinutes + lengthMm / rapidRateMmMin;
        if (!Number.isFinite(nextRapid) || !Number.isFinite(nextEst)) {
          parseErrors.push({
            line: lineNum,
            reason: 'numeric-overflow',
            message: 'Cumulative rapid distance overflows finite numeric range.',
          });
        } else {
          rapidDistanceMm = nextRapid;
          estimatedMinutes = nextEst;
        }
      } else {
        const rate = state.feedMmMin > 0 ? state.feedMmMin : 1000;
        const nextCut = cutDistanceMm + lengthMm;
        const nextEst = estimatedMinutes + lengthMm / rate;
        if (!Number.isFinite(nextCut) || !Number.isFinite(nextEst)) {
          parseErrors.push({
            line: lineNum,
            reason: 'numeric-overflow',
            message: 'Cumulative cut distance overflows finite numeric range.',
          });
        } else {
          cutDistanceMm = nextCut;
          estimatedMinutes = nextEst;
        }
      }
    }

    if (lateralMachineRapid && !unknownAxes.has('z')) {
      machineRapids.push({ line: lineNum, code: nonModalCode, zMm: state.pos.z, units: activeUnits });
    }
    for (const axis of homedAxes) unknownAxes.add(axis);
  }

  return {
    moves,
    codes,
    arcErrors,
    parseErrors,
    toolChanges,
    spindleEvents,
    programEndLines,
    machineRapids,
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
