import assert from 'node:assert/strict';
import test from 'node:test';
import { INCH_TO_MM, resolveMachine } from '../site/js/linter/machines.js';
import { parseGcode, stripCommentsWithErrors } from '../site/js/linter/parser.js';
import { SAMPLES } from '../site/js/linter/samples.js';
import { validateGcode } from '../site/js/linter/validator.js';

function issueIds(result) {
  return new Set(result.issues.map((i) => i.id));
}

test('stripCommentsWithErrors removes parenthetical and semicolon comments outside parens', () => {
  assert.equal(stripCommentsWithErrors('N10 G1 (move right) X1.5 ; end').text, 'N10 G1  X1.5');
  assert.equal(stripCommentsWithErrors('(full line comment)').text, '');
  assert.equal(stripCommentsWithErrors('(note; check) G0 Z-30').text, 'G0 Z-30');
});

test('semicolon inside parentheses does not truncate G-code', () => {
  const res = validateGcode('G21 G90\nG0 Z5\n(note; check) G0 Z-30\nM5\nM30', { machineId: 'avid-pro6096' });
  assert.equal(res.parsed.moves.length, 2);
  assert.ok(issueIds(res).has('rapid-plunge'));
});

test('exact cardinal extrema catch full-circle arc travel violations', () => {
  const res = validateGcode('G21 G90\nG0 Z5\nG2 I762 J30 F200\nM5\nM30', { machineId: 'avid-pro6096' });
  const spanX = res.parsed.bounds.maxX - res.parsed.bounds.minX;
  assert.ok(spanX > 1525, `expected exact X span > 1525, got ${spanX}`);
  assert.ok(issueIds(res).has('travel-exceeded'));

  const xzRes = validateGcode('G21 G90\nM3 S12000\nG0 Z5\nG18 G2 X0 Z5 I0 K-30 F200\nM5\nM30', {
    machineId: 'avid-pro6096',
    zZero: 'top',
    thicknessMm: 18,
  });
  assert.ok(xzRes.parsed.bounds.minZ <= -54.99, `expected exact minZ <= -55, got ${xzRes.parsed.bounds.minZ}`);
  assert.ok(issueIds(xzRes).has('spoilboard-gouge'));
});

test('parser handles modal G-code, units, incremental mode, arcs, and metrics', () => {
  const gcode = [
    'G20 G90 G17 G54',
    'M3 S16000',
    'G0 Z0.25',
    'G1 Z-0.25 F30',
    'X2.0 Y0.0 F60',
    'G91',
    'G1 X1.0',
    'G90',
    'G3 X3.0 Y2.0 I0.0 J1.0',
    'M5',
    'M30',
  ].join('\n');

  const parsed = parseGcode(gcode);
  assert.equal(parsed.hasUnits, true);
  assert.equal(parsed.detectedUnits, 'inch');
  assert.equal(parsed.finalSpindleOn, false);
  assert.deepEqual(parsed.workOffsets, ['G54']);
  assert.equal(parsed.arcErrors.length, 0);
  assert.ok(parsed.cutDistanceMm > 0);
  assert.ok(parsed.rapidDistanceMm > 0);
  assert.ok(parsed.estimatedMinutes > 0);
  assert.ok(Math.abs(parsed.bounds.maxX - 4 * INCH_TO_MM) < 0.1);
  assert.ok(Math.abs(parsed.bounds.maxY - 2 * INCH_TO_MM) < 0.1);
  assert.ok(Math.abs(parsed.bounds.minZ + 0.25 * INCH_TO_MM) < 0.1);
});

test('clean HackRVA Avid Mach4 sample passes with 0 errors and 0 warnings', () => {
  const res = validateGcode(SAMPLES.cleanAvid.gcode, {
    machineId: 'avid-pro6096',
    zZero: 'top',
    thicknessMm: 0.75 * INCH_TO_MM,
    safeZMm: 0.25 * INCH_TO_MM,
  });
  assert.equal(res.summary.errors, 0, JSON.stringify(res.issues, null, 2));
  assert.equal(res.summary.warnings, 0, JSON.stringify(res.issues, null, 2));
  assert.equal(res.summary.passed, true);
});

test('horror show sample triggers expected errors on Avid and adds GRBL errors on X-Carve', () => {
  const avidRes = validateGcode(SAMPLES.horrorShow.gcode, {
    machineId: 'avid-pro6096',
    zZero: 'top',
    thicknessMm: 0.75 * INCH_TO_MM,
  });
  const avidIds = issueIds(avidRes);
  for (const expected of [
    'rapid-plunge',
    'rapid-into-stock',
    'cut-spindle-off',
    'spoilboard-gouge',
    'rpm-out-of-range',
    'plunge-too-fast',
    'arc-invalid',
    'unsafe-tool-change',
    'missing-footer',
  ]) {
    assert.ok(avidIds.has(expected), `expected Avid finding "${expected}", got ${[...avidIds]}`);
  }

  const xcarveRes = validateGcode(SAMPLES.horrorShow.gcode, {
    machineId: 'xcarve',
    zZero: 'top',
    thicknessMm: 0.75 * INCH_TO_MM,
  });
  assert.ok(issueIds(xcarveRes).has('controller-unsupported'));
});

test('rule: missing-units', () => {
  const res = validateGcode('M3 S16000\nG0 Z5\nG1 X10 F1000\nM5\nM30', { machineId: 'xcarve' });
  assert.ok(issueIds(res).has('missing-units'));
});

test('rule: missing-feedrate', () => {
  const res = validateGcode('G21 G90\nM3 S16000\nG1 X10 Y10\nM5\nM30', { machineId: 'xcarve' });
  assert.ok(issueIds(res).has('missing-feedrate'));
});

test('rule: spoilboard-gouge works for both zZero top and zZero spoilboard', () => {
  const topGcode = 'G21 G90\nM3 S16000\nG0 Z5\nG1 Z-19.0 F400\nM5\nM30';
  const topRes = validateGcode(topGcode, {
    machineId: 'xcarve',
    zZero: 'top',
    thicknessMm: 18,
    spoilboardAllowanceMm: 0.5,
  });
  assert.ok(issueIds(topRes).has('spoilboard-gouge'));

  const bedGcode = 'G21 G90\nM3 S16000\nG0 Z25\nG1 Z-1.0 F400\nM5\nM30';
  const bedRes = validateGcode(bedGcode, {
    machineId: 'xcarve',
    zZero: 'spoilboard',
    thicknessMm: 18,
    spoilboardAllowanceMm: 0.5,
  });
  assert.ok(issueIds(bedRes).has('spoilboard-gouge'));

  // Rapid plunge + XY move below stock top in spoilboard mode must flag both checks
  const bedRapid = 'G21 G90\nM3 S16000\nG0 Z25\nG0 Z10\nG0 X50\nM5\nM30';
  const bedRapidRes = validateGcode(bedRapid, {
    machineId: 'xcarve',
    zZero: 'spoilboard',
    thicknessMm: 18,
  });
  assert.ok(issueIds(bedRapidRes).has('rapid-into-stock'));
  assert.ok(issueIds(bedRapidRes).has('rapid-plunge'));
});

test('rule: travel-exceeded respects X-Carve 750 vs 1000 variant', () => {
  const gcode = 'G21 G90\nM3 S16000\nG0 Z5\nG1 X900 F1000\nM5\nM30';
  const res750 = validateGcode(gcode, { machineId: 'xcarve', machineOverrides: { variant: '750' } });
  const res1000 = validateGcode(gcode, { machineId: 'xcarve', machineOverrides: { variant: '1000' } });
  assert.ok(issueIds(res750).has('travel-exceeded'));
  assert.ok(!issueIds(res1000).has('travel-exceeded'));
  assert.equal(resolveMachine('xcarve', { variant: '1000' }).travelMm.x, 1000);
});

test('rule: rpm-out-of-range catches S0 and out-of-band speeds', () => {
  const s0 = validateGcode('G21 G90\nM3 S0\nG1 X10 F500\nM5\nM30', { machineId: 'xcarve' });
  const s0Issue = s0.issues.find((i) => i.id === 'rpm-out-of-range');
  assert.equal(s0Issue?.severity, 'error');

  const high = validateGcode('G21 G90\nS35000 M3\nG1 X10 F500\nM5\nM30', { machineId: 'xcarve' });
  assert.ok(issueIds(high).has('rpm-out-of-range'));
});

test('rule: arc-invalid catches missing I/J/R, impossible R, and radius mismatch', () => {
  const missing = parseGcode('G21 G90\nG2 X10 Y0');
  assert.equal(missing.arcErrors[0]?.reason, 'missing-params');

  const impossible = parseGcode('G21 G90\nG2 X20 Y0 R5');
  assert.equal(impossible.arcErrors[0]?.reason, 'impossible-radius');

  const mismatch = parseGcode('G21 G90\nG2 X10 Y10 I2 J0');
  assert.equal(mismatch.arcErrors[0]?.reason, 'radius-mismatch');

  const valid = parseGcode('G21 G90\nG2 X10 Y10 I10 J0');
  assert.equal(valid.arcErrors.length, 0);
  assert.ok(valid.moves[0].points.length > 4);
});

test('rule: controller-unsupported flags GRBL incompatible codes on X-Carve', () => {
  for (const code of ['M6', 'G41', 'G42', 'G43', 'G81', 'G83', 'G98']) {
    const res = validateGcode(`G21 G90\n${code}\nM5\nM30`, { machineId: 'xcarve' });
    assert.ok(issueIds(res).has('controller-unsupported'), `expected ${code} flagged`);
  }
});

test('rule: unsafe-tool-change and missing-footer', () => {
  const tcOn = validateGcode('G20 G90\nS16000 M3\nG1 Z-0.2 F30\nT2 M6\nM5\nM30', {
    machineId: 'avid-pro6096',
  });
  assert.equal(tcOn.issues.find((i) => i.id === 'unsafe-tool-change')?.severity, 'error');

  const tcLowZ = validateGcode('G20 G90\nS16000 M3\nG1 Z0.05 F30\nM5\nT2 M6\nM30', {
    machineId: 'avid-pro6096',
    safeZMm: 0.25 * INCH_TO_MM,
  });
  assert.equal(tcLowZ.issues.find((i) => i.id === 'unsafe-tool-change')?.severity, 'warning');

  const noFooter = validateGcode('G20 G90\nS16000 M3\nG1 X2 F60', { machineId: 'avid-pro6096' });
  assert.ok(issueIds(noFooter).has('missing-footer'));
});

test('comments or % only yields no-motion and passed=false', () => {
  for (const input of ['%', '(comment only)\n; another comment\n', '%\n(header)\n%']) {
    const res = validateGcode(input, { machineId: 'avid-pro6096' });
    assert.equal(res.parsed.moves.length, 0);
    assert.equal(res.summary.noMotion, true);
    assert.equal(res.summary.passed, false);
    assert.ok(issueIds(res).has('no-motion'));
  }
});

test('G18/G19 arcs validate missing params and modal full-circle arcs emit', () => {
  const g18Bad = validateGcode('G21 G90\nG18\nG0 Z5\nG2 X10 F100\nM30', { machineId: 'avid-pro6096' });
  assert.ok(issueIds(g18Bad).has('arc-invalid'));
  assert.equal(g18Bad.summary.passed, false);

  const g19Bad = validateGcode('G21 G90\nG19\nG0 Z5\nG3 Y10 F100\nM30', { machineId: 'avid-pro6096' });
  assert.ok(issueIds(g19Bad).has('arc-invalid'));
  assert.equal(g19Bad.summary.passed, false);

  const g18Good = parseGcode('G21 G90\nG18\nG0 X0 Z0\nG2 X10 Z10 I10 K0 F100\nM30');
  assert.equal(g18Good.arcErrors.length, 0);
  assert.ok(g18Good.moves[1].points.length > 4);

  const modalCircles = parseGcode('G21 G90\nG0 X10 Y0\nG2 I-10 J0 F100\nI-10 J0\nM30');
  assert.equal(modalCircles.arcErrors.length, 0);
  assert.equal(modalCircles.moves.length, 3);
  assert.equal(modalCircles.moves[2].type, 'G2');
  assert.ok(modalCircles.moves[2].lengthMm > 60);
});

test('G20/G21 applies to the whole block regardless of word order', () => {
  const g21After = parseGcode('G20 G90\nG0 Z1\nG1 X1 F60 G21\nM30');
  const g21Before = parseGcode('G20 G90\nG0 Z1\nG1 G21 X1 F60\nM30');
  assert.equal(g21After.moves[1].feedMmMin, g21Before.moves[1].feedMmMin);
  assert.equal(g21After.moves[1].feedMmMin, 60);
  assert.equal(g21After.moves[1].to.x, g21Before.moves[1].to.x);
  assert.equal(g21After.moves[1].to.x, 1);
  assert.equal(g21After.estimatedMinutes, g21Before.estimatedMinutes);

  const g20After = parseGcode('G21 G90\nG0 Z10\nG1 X1 F60 G20\nM30');
  const g20Before = parseGcode('G21 G90\nG0 Z10\nG1 G20 X1 F60\nM30');
  assert.equal(g20After.moves[1].feedMmMin, g20Before.moves[1].feedMmMin);
  assert.equal(g20After.moves[1].to.x, g20Before.moves[1].to.x);
});

test('vertical-plane arc catches cut-spindle-off, spoilboard-gouge, and plunge-too-fast', () => {
  const res = validateGcode('G21 G90\nG18\nG0 Z5\nG0 X30\nG2 X90 I30 K0 F100\nM30', { machineId: 'avid-pro6096' });
  const ids = issueIds(res);
  assert.equal(res.summary.passed, false);
  assert.ok(ids.has('cut-spindle-off'), `expected cut-spindle-off, got ${[...ids]}`);
  assert.ok(ids.has('spoilboard-gouge'), `expected spoilboard-gouge, got ${[...ids]}`);

  const fastRes = validateGcode('G21 G90\nM3 S16000\nG18\nG0 Z5\nG0 X30\nG2 X90 I30 K0 F3000\nM5\nM30', {
    machineId: 'avid-pro6096',
  });
  assert.ok(issueIds(fastRes).has('plunge-too-fast'));
});

test('nested and unclosed parens fail closed and trailing G-code is parsed', () => {
  const nested = validateGcode('G21 G90\nS16000 M3\nG0 Z5\n((decoy) G0 Z-50 )\nG1 X10 Z-1 F500\nG0 Z5\nM5\nM30', {
    machineId: 'xcarve',
  });
  assert.equal(nested.summary.passed, false);
  assert.ok(issueIds(nested).has('parse-error'));
  assert.ok(issueIds(nested).has('rapid-plunge'));

  const unclosed = validateGcode('G21 G90\n(unclosed comment\nG0 Z5\nM30', { machineId: 'avid-pro6096' });
  assert.equal(unclosed.summary.passed, false);
  assert.ok(issueIds(unclosed).has('parse-error'));
});

test('zero-move spindle, macros, unmodeled cycles, and garbage fail closed', () => {
  const spindleOnly = validateGcode('M3 S16000', { machineId: 'avid-pro6096' });
  assert.equal(spindleOnly.summary.passed, false);
  assert.ok(issueIds(spindleOnly).has('no-motion'));
  assert.ok(issueIds(spindleOnly).has('missing-units'));
  assert.ok(issueIds(spindleOnly).has('missing-footer'));

  const canned = validateGcode('G81 X10 Y10 Z-50 R0.1 F20', { machineId: 'avid-pro6096' });
  assert.equal(canned.summary.passed, false);
  assert.ok(issueIds(canned).has('parse-error'));

  for (const bad of [
    'G20 G90\n#1=-5.0\nS16000 M3\nG0 Z#1\nM5\nM30',
    'G20 G90\nG0 Z[-5.0]\nM30',
    'O100\nM98 P1\nM30',
    'NOT VALID GCODE',
  ]) {
    const res = validateGcode(bad, { machineId: 'avid-pro6096' });
    assert.equal(res.summary.passed, false, `expected fail-closed for: ${bad}`);
    assert.ok(res.summary.errors > 0);
  }
});

test('bare M3, same-line M3 S0 after S3000, and negative S are errors', () => {
  const bare = validateGcode('G20 G90\nM3\nG0 Z0.5\nG1 Z-0.5 F30\nM5\nM30', { machineId: 'avid-pro6096' });
  assert.equal(bare.issues.find((i) => i.id === 'rpm-out-of-range')?.severity, 'error');

  const sameLine = validateGcode('G20 G90\nS3000\nM3 S0\nG0 Z0.5\nG1 X1 Z-0.1 F30\nM5\nM30', {
    machineId: 'avid-pro6096',
  });
  assert.equal(sameLine.issues.find((i) => i.id === 'rpm-out-of-range')?.severity, 'error');

  const neg = validateGcode('G20 G90\nM3 S-500\nG1 X1 F30\nM5\nM30', { machineId: 'avid-pro6096' });
  assert.equal(neg.issues.find((i) => i.id === 'rpm-out-of-range')?.severity, 'error');
});

test('G18/G19 vertical tangent exceeds plunge limit even on small arcs', () => {
  const res = validateGcode('G21 G90\nM3 S16000\nG0 Z1\nG18\nG2 X0 Z1 I0 K-2 F1600\nM5\nM30', {
    machineId: 'avid-pro6096',
  });
  assert.ok(issueIds(res).has('plunge-too-fast'), `expected plunge-too-fast, got ${[...issueIds(res)]}`);
  const arcMove = res.parsed.moves[1];
  assert.ok(Math.abs(arcMove.maxDownwardRatio - 1) < 1e-9, `expected exact vertical tangent ratio 1, got ${arcMove.maxDownwardRatio}`);

  const g19Res = validateGcode('G21 G90\nM3 S16000\nG0 Z2\nG19 G2 Y0 Z-2 J0 K-2 F1600\nM5\nM30', {
    machineId: 'avid-pro6096',
  });
  const g19Plunge = g19Res.issues.find((i) => i.id === 'plunge-too-fast');
  assert.equal(g19Plunge?.severity, 'warning');
  const g19ArcMove = g19Res.parsed.moves[1];
  assert.ok(Math.abs(g19ArcMove.maxDownwardRatio - 1) < 1e-9, `expected exact G19 vertical tangent ratio 1, got ${g19ArcMove.maxDownwardRatio}`);
});

test('bare CR line endings split cleanly and duplicate axis words fail closed', () => {
  const crRes = validateGcode('G21 G90\rG0 Z5\rG0 Z-30\rG0 Z5\rM5\rM30', { machineId: 'avid-pro6096' });
  assert.equal(crRes.parsed.moves.length, 3);
  assert.ok(issueIds(crRes).has('rapid-plunge'));

  const dupRes = validateGcode('G21 G90\nG0 Z-30 Z5\nM5\nM30', { machineId: 'avid-pro6096' });
  assert.equal(dupRes.summary.passed, false);
  assert.ok(issueIds(dupRes).has('parse-error'));
});

test('rule: plunge-too-fast catches vertical rapid-like G1 plunges', () => {
  const res = validateGcode('G21 G90\nM3 S16000\nG0 Z5\nG1 Z-5 F1200\nM5\nM30', {
    machineId: 'xcarve',
  });
  assert.ok(issueIds(res).has('plunge-too-fast'));
});
