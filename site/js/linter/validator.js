import { formatFeed, formatLength, resolveMachine } from './machines.js';
import { parseGcode } from './parser.js';

const TOL_MM = 0.02;
const DEFAULT_THICKNESS_MM = 19.05; // 3/4" plywood

function addIssue(issues, { id, severity, line, moveIndex = null, message, fix }) {
  issues.push({ id, severity, line, moveIndex, message, fix });
}

export function validateGcode(source, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const machine = resolveMachine(opts.machineId, opts.machineOverrides);
  const parsed = parseGcode(source, {
    defaultUnits: opts.defaultUnits ?? machine.defaultUnits,
    rapidRateMmMin: machine.maxRapidMmMin,
  });

  const units = parsed.detectedUnits;
  const zZero = opts.zZero === 'spoilboard' ? 'spoilboard' : 'top';
  const invalidSetup = [];
  const readSetupMm = (key, fallback, minExclusive) => {
    const value = opts[key];
    if (typeof value === 'number' && Number.isFinite(value) && (minExclusive ? value > 0 : value >= 0)) return value;
    if (value !== undefined) invalidSetup.push(`${key} (${typeof value === 'number' ? value : typeof value})`);
    return fallback;
  };
  let thicknessMm = readSetupMm('thicknessMm', DEFAULT_THICKNESS_MM, true);
  let spoilboardAllowanceMm = readSetupMm('spoilboardAllowanceMm', machine.defaultSpoilboardAllowanceMm, false);
  let safeZMm = readSetupMm('safeZMm', machine.defaultSafeZMm, false);

  let stockTopMm = zZero === 'spoilboard' ? thicknessMm : 0;
  let stockBottomMm = zZero === 'spoilboard' ? 0 : -thicknessMm;
  let maxCutDepthLimitMm = stockBottomMm - spoilboardAllowanceMm;
  let safeClearZMm = stockTopMm + safeZMm;
  if (!Number.isFinite(maxCutDepthLimitMm)) {
    invalidSetup.push('thicknessMm + spoilboardAllowanceMm (overflow)');
    thicknessMm = DEFAULT_THICKNESS_MM;
    spoilboardAllowanceMm = machine.defaultSpoilboardAllowanceMm;
    stockTopMm = zZero === 'spoilboard' ? thicknessMm : 0;
    stockBottomMm = zZero === 'spoilboard' ? 0 : -thicknessMm;
    maxCutDepthLimitMm = stockBottomMm - spoilboardAllowanceMm;
    safeClearZMm = stockTopMm + safeZMm;
  }
  if (!Number.isFinite(safeClearZMm)) {
    invalidSetup.push('thicknessMm + safeZMm (overflow)');
    safeZMm = machine.defaultSafeZMm;
    safeClearZMm = stockTopMm + safeZMm;
  }

  const issues = [];

  if (invalidSetup.length > 0) {
    addIssue(issues, {
      id: 'invalid-setup',
      severity: 'error',
      line: 1,
      message: `Invalid stock/clearance setup: ${invalidSetup.join(', ')}. Depth and clearance checks ran against machine defaults instead.`,
      fix: 'Pass a finite positive thicknessMm and finite non-negative spoilboardAllowanceMm and safeZMm.',
    });
  }

  for (const err of parsed.parseErrors) {
    addIssue(issues, {
      id: 'parse-error',
      severity: 'error',
      line: err.line,
      message: err.message,
      fix: 'Remove unsupported macros/comments/unmodeled cycles or rewrite as explicit G0/G1/G2/G3 moves.',
    });
  }

  if (parsed.workOffsets.length > 1) {
    addIssue(issues, {
      id: 'parse-error',
      severity: 'error',
      line: 1,
      message: `Program switches between multiple work coordinate offsets (${parsed.workOffsets.join(', ')}), which cannot be statically verified against a single Z-zero/stock frame.`,
      fix: 'Export each work coordinate setup as a separate program.',
    });
  }

  const hasSpindleStart = parsed.spindleEvents.some((ev) => ev.on);
  if (!parsed.hasUnits && (parsed.moves.length > 0 || hasSpindleStart)) {
    addIssue(issues, {
      id: 'missing-units',
      severity: 'error',
      line: 1,
      message: 'Program never specifies units (G20 for inches or G21 for millimeters).',
      fix: 'Add G20 (inch) or G21 (mm) at the top of the file before any motion.',
    });
  }

  for (const err of parsed.arcErrors) {
    addIssue(issues, {
      id: 'arc-invalid',
      severity: 'error',
      line: err.line,
      moveIndex: err.moveIndex,
      message: err.message,
      fix: 'Verify arc I/J center offsets or R radius in your CAM post-processor.',
    });
  }

  const unsupportedSet = new Set(machine.unsupportedCodes);
  if (unsupportedSet.size > 0) {
    for (const entry of parsed.codes) {
      if (unsupportedSet.has(entry.code)) {
        addIssue(issues, {
          id: 'controller-unsupported',
          severity: 'error',
          line: entry.line,
          message: `${entry.code} is not supported by ${machine.shortName} (${machine.controller.toUpperCase()}).`,
          fix: `Export with a GRBL post-processor (split tool changes into separate files; replace canned cycles/cutter comp).`,
        });
      }
    }
  }

  const flaggedRpmErrors = new Set();
  const flaggedRpmWarnings = new Set();
  for (const ev of parsed.spindleEvents) {
    if (!ev.on) continue;
    if (ev.rpm === null || !Number.isFinite(ev.rpm) || ev.rpm <= 0) {
      if (flaggedRpmErrors.has(ev.line)) continue;
      flaggedRpmErrors.add(ev.line);
      const label = ev.rpm === null ? 'no active S speed (0 RPM)' : `S${ev.rpm}`;
      addIssue(issues, {
        id: 'rpm-out-of-range',
        severity: 'error',
        line: ev.line,
        message: `Spindle turned on with ${label}.`,
        fix: `Set spindle speed between ${machine.rpmMin} and ${machine.rpmMax} RPM for ${machine.shortName}.`,
      });
    } else if (ev.rpm < machine.rpmMin || ev.rpm > machine.rpmMax) {
      if (flaggedRpmWarnings.has(ev.line) || flaggedRpmErrors.has(ev.line)) continue;
      flaggedRpmWarnings.add(ev.line);
      addIssue(issues, {
        id: 'rpm-out-of-range',
        severity: 'warning',
        line: ev.line,
        message: `Spindle speed S${ev.rpm} is outside ${machine.shortName} range (${machine.rpmMin}–${machine.rpmMax} RPM).`,
        fix: `Adjust S value into ${machine.rpmMin}–${machine.rpmMax} RPM (or update the machine override if using a different spindle).`,
      });
    }
  }

  for (const tc of parsed.toolChanges) {
    if (tc.spindleOn) {
      addIssue(issues, {
        id: 'unsafe-tool-change',
        severity: 'error',
        line: tc.line,
        message: `Tool change M6${tc.tool !== null ? ` (T${tc.tool})` : ''} issued while spindle is still running.`,
        fix: 'Issue M5 to stop the spindle and retract Z above safe height before M6.',
      });
    } else if (tc.hasMoved && tc.zMm < safeClearZMm - TOL_MM) {
      addIssue(issues, {
        id: 'unsafe-tool-change',
        severity: 'warning',
        line: tc.line,
        message: `Tool change M6${tc.tool !== null ? ` (T${tc.tool})` : ''} issued with Z at ${formatLength(tc.zMm, tc.units)}, below safe clearance (${formatLength(safeClearZMm, tc.units)}).`,
        fix: `Retract Z to at least ${formatLength(safeClearZMm, tc.units)} before M6.`,
      });
    }
  }

  let reportedMissingFeed = false;
  for (let idx = 0; idx < parsed.moves.length; idx++) {
    const move = parsed.moves[idx];
    const moveUnits = move.units;
    const dx = move.to.x - move.from.x;
    const dy = move.to.y - move.from.y;
    const dz = move.to.z - move.from.z;
    const xyLen = Math.hypot(dx, dy);
    const minZ = move.minZ;

    if (move.type === 'G0') {
      if (xyLen > TOL_MM && minZ < stockTopMm - TOL_MM) {
        addIssue(issues, {
          id: 'rapid-into-stock',
          severity: 'error',
          line: move.line,
          moveIndex: idx,
          message: `Rapid G0 XY move occurs below stock top (Z=${formatLength(minZ, moveUnits)} < ${formatLength(stockTopMm, moveUnits)}).`,
          fix: `Retract Z to safe height (${formatLength(safeClearZMm, moveUnits)}) before rapid XY moves.`,
        });
      }
      if (dz < -TOL_MM && move.to.z < stockTopMm - TOL_MM) {
        addIssue(issues, {
          id: 'rapid-plunge',
          severity: 'error',
          line: move.line,
          moveIndex: idx,
          message: `Rapid G0 plunges into stock (Z ${formatLength(move.from.z, moveUnits)} → ${formatLength(move.to.z, moveUnits)}).`,
          fix: 'Change plunging move into stock from G0 to G1 with a safe plunge feedrate.',
        });
      }
    } else {
      if (!reportedMissingFeed && (move.feedMmMin === null || move.feedMmMin <= 0)) {
        reportedMissingFeed = true;
        addIssue(issues, {
          id: 'missing-feedrate',
          severity: 'error',
          line: move.line,
          moveIndex: idx,
          message: `${move.type} feed move has no active F feedrate.`,
          fix: 'Set a feedrate (e.g. F60 for in/min or F1500 for mm/min) before or on the first cutting move.',
        });
      }

      if (!move.spindleOn && minZ < stockTopMm - TOL_MM) {
        addIssue(issues, {
          id: 'cut-spindle-off',
          severity: 'error',
          line: move.line,
          moveIndex: idx,
          message: `${move.type} cuts into material (Z=${formatLength(minZ, moveUnits)}) while spindle is off.`,
          fix: 'Start the spindle with M3 S<rpm> (and dwell if needed) before lowering into stock.',
        });
      }

      if (minZ < maxCutDepthLimitMm - TOL_MM) {
        const excessMm = maxCutDepthLimitMm - minZ;
        addIssue(issues, {
          id: 'spoilboard-gouge',
          severity: 'error',
          line: move.line,
          moveIndex: idx,
          message: `Cut reaches Z=${formatLength(minZ, moveUnits)}, gouging ${formatLength(excessMm, moveUnits)} past spoilboard allowance (${formatLength(maxCutDepthLimitMm, moveUnits)} limit).`,
          fix: 'Check stock thickness, Z-zero setting (top vs spoilboard), and cut depth in CAM.',
        });
      }

      if (move.feedMmMin !== null && move.feedMmMin > 0 && move.maxDownwardRatio > 0) {
        const maxPlunge = move.feedMmMin * move.maxDownwardRatio;
        if (maxPlunge > machine.maxPlungeMmMin + 0.5) {
          addIssue(issues, {
            id: 'plunge-too-fast',
            severity: 'warning',
            line: move.line,
            moveIndex: idx,
            message: `Vertical plunge rate (${formatFeed(maxPlunge, moveUnits)}) exceeds safe limit (${formatFeed(machine.maxPlungeMmMin, moveUnits)}).`,
            fix: `Reduce plunge feedrate to ≤ ${formatFeed(machine.maxPlungeMmMin, moveUnits)} or use a ramp entry.`,
          });
        }
      }
    }
  }

  for (const rapid of parsed.machineRapids) {
    if (rapid.zMm < stockTopMm - TOL_MM) {
      addIssue(issues, {
        id: 'rapid-into-stock',
        severity: 'error',
        line: rapid.line,
        message: `${rapid.code} homing/machine-coordinate X/Y rapid starts below stock top (Z=${formatLength(rapid.zMm, rapid.units)} < ${formatLength(stockTopMm, rapid.units)}).`,
        fix: `Retract Z to safe height (${formatLength(safeClearZMm, rapid.units)}) or home Z first before moving X/Y to a machine position.`,
      });
    }
  }

  if (parsed.bounds) {
    const spanX = parsed.bounds.maxX - parsed.bounds.minX;
    const spanY = parsed.bounds.maxY - parsed.bounds.minY;
    const spanZ = parsed.bounds.maxZ - parsed.bounds.minZ;
    const checks = [
      { axis: 'X', span: spanX, max: machine.travelMm.x },
      { axis: 'Y', span: spanY, max: machine.travelMm.y },
      { axis: 'Z', span: spanZ, max: machine.travelMm.z },
    ];
    for (const c of checks) {
      if (c.span > c.max + TOL_MM) {
        addIssue(issues, {
          id: 'travel-exceeded',
          severity: 'error',
          line: 1,
          message: `${c.axis} travel span (${formatLength(c.span, units)}) exceeds ${machine.shortName} limit (${formatLength(c.max, units)}).`,
          fix: `Scale down or re-orient the job, or tile it to fit inside ${formatLength(c.max, units)}.`,
        });
      }
    }
  }

  if (parsed.moves.length === 0) {
    addIssue(issues, {
      id: 'no-motion',
      severity: 'error',
      line: 1,
      message: 'No motion commands (G0/G1/G2/G3) found in this input.',
      fix: 'Check that the program contains valid CNC toolpath moves and not just comments or % delimiters.',
    });
  }
  if (parsed.finalSpindleOn || parsed.codes.length > 0) {
    const endedSpindleOn = parsed.finalSpindleOn;
    const hasProgramEnd = parsed.programEndLines.length > 0;
    if (endedSpindleOn || !hasProgramEnd) {
      const missingParts = [];
      if (endedSpindleOn) missingParts.push('M5 (spindle stop)');
      if (!hasProgramEnd) missingParts.push('M30/M2 (program end)');
      addIssue(issues, {
        id: 'missing-footer',
        severity: 'warning',
        line: parsed.totalLines,
        message: `Program ends without ${missingParts.join(' and ')}.`,
        fix: 'End every job with a safe Z retract, M5, and M30 (or M2).',
      });
    }
  }

  const errors = issues.filter((i) => i.severity === 'error').length;
  const warnings = issues.filter((i) => i.severity === 'warning').length;
  const noMotion = parsed.moves.length === 0;

  return {
    machine,
    units,
    stockTopMm,
    stockBottomMm,
    maxCutDepthLimitMm,
    parsed,
    issues,
    summary: {
      errors,
      warnings,
      noMotion,
      passed: errors === 0,
    },
  };
}
