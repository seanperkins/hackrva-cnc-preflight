import assert from 'node:assert/strict';
import test from 'node:test';
import { INCH_TO_MM, resolveMachine } from '../site/js/linter/machines.js';
import { parseGcode, stripComments } from '../site/js/linter/parser.js';
import { SAMPLES } from '../site/js/linter/samples.js';
import { validateGcode } from '../site/js/linter/validator.js';

function issueIds(result) {
  return new Set(result.issues.map((i) => i.id));
}

test('stripComments removes parenthetical and semicolon comments', () => {
  assert.equal(stripComments('N10 G1 (move right) X1.5 ; end'), 'N10 G1  X1.5');
  assert.equal(stripComments('(full line comment)'), '');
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

test('rule: plunge-too-fast catches vertical rapid-like G1 plunges', () => {
  const res = validateGcode('G21 G90\nM3 S16000\nG0 Z5\nG1 Z-5 F1200\nM5\nM30', {
    machineId: 'xcarve',
  });
  assert.ok(issueIds(res).has('plunge-too-fast'));
});
