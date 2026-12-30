import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { el } from '../site/js/dom.js';
import { INCH_TO_MM } from '../site/js/linter/machines.js';
import { parseGcode, stripCommentsWithErrors } from '../site/js/linter/parser.js';
import { validateGcode } from '../site/js/linter/validator.js';
import { applyDogbones, computeDogboneCorner } from '../site/js/parametric/dogbone.js';
import { toDxfR12, toSvg } from '../site/js/parametric/dxf.js';
import { TEMPLATES } from '../site/js/parametric/templates.js';

const GADGET_DIR = path.resolve(import.meta.dirname, '..', 'site', 'gadgets');

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function issueIds(res) {
  return new Set(res.issues.map((i) => i.id));
}

function assertValidDxfStructure(dxf) {
  const lines = dxf.split('\r\n');
  assert.equal(lines[lines.length - 1], '', 'DXF should terminate with CRLF');
  assert.equal((lines.length - 1) % 2, 0, 'DXF must contain balanced code/value pairs');
  assert.ok(!dxf.includes('NaN') && !dxf.includes('Infinity'), 'DXF must never contain NaN/Infinity');
  const pairCodes = [];
  for (let i = 0; i < lines.length - 1; i += 2) {
    assert.match(lines[i], /^\d+$/, `Invalid DXF group code at pair ${i / 2}: ${lines[i]}`);
    pairCodes.push([lines[i], lines[i + 1]]);
  }
  const sections = pairCodes.filter(([c, v]) => c === '0' && v === 'SECTION').length;
  const endsecs = pairCodes.filter(([c, v]) => c === '0' && v === 'ENDSEC').length;
  assert.equal(sections, endsecs);
  assert.equal(sections, 3, 'DXF R12 should contain HEADER, TABLES, ENTITIES sections');
  const polylines = pairCodes.filter(([c, v]) => c === '0' && v === 'POLYLINE').length;
  const seqends = pairCodes.filter(([c, v]) => c === '0' && v === 'SEQEND').length;
  assert.equal(polylines, seqends);
  assert.deepEqual(pairCodes[pairCodes.length - 1], ['0', 'EOF']);
}

function assertValidSvgStructure(svg) {
  assert.ok(svg.startsWith('<svg ') && svg.trimEnd().endsWith('</svg>'));
  assert.ok(!svg.includes('NaN') && !svg.includes('Infinity'));
  assert.ok(!/<script/i.test(svg), 'SVG must not contain script tags');
  // Strip quoted attribute values so escaped text inside aria-label is not misread as an attribute
  const withoutQuotedVals = svg.replace(/"[^"]*"/g, '""');
  assert.ok(!/\son[a-z]+\s*=/i.test(withoutQuotedVals), 'SVG must not contain event handler attributes');
  for (const m of svg.matchAll(/<circle[^>]*\sr="([^"]+)"/g)) {
    const r = Number(m[1]);
    assert.ok(Number.isFinite(r) && r > 0, `SVG circle radius must be positive, got ${m[1]}`);
  }
}

test('property: line-ending equivalence (LF, CRLF, bare CR, mixed) across 100 generated programs', () => {
  const rand = mulberry32(101);
  for (let trial = 0; trial < 100; trial++) {
    const units = rand() < 0.5 ? 'G21' : 'G20';
    const scale = units === 'G21' ? 1 : 1 / INCH_TO_MM;
    const zSafe = (5 * scale).toFixed(3);
    const zCut = (-(1 + rand() * 15) * scale).toFixed(3);
    const x1 = ((5 + rand() * 80) * scale).toFixed(3);
    const y1 = ((5 + rand() * 80) * scale).toFixed(3);
    const feed = (300 * scale).toFixed(1);
    const lines = [
      `(Trial ${trial}; comment with semicolon)`,
      `${units} G90 G17`,
      `S16000 M3`,
      `G0 Z${zSafe}`,
      `G1 Z${zCut} F${feed}`,
      `G1 X${x1} Y${y1} ; trailing comment`,
      `G0 Z${zSafe}`,
      `M5`,
      `M30`,
    ];

    const lf = validateGcode(lines.join('\n'), { machineId: 'avid-pro6096' });
    const crlf = validateGcode(lines.join('\r\n'), { machineId: 'avid-pro6096' });
    const cr = validateGcode(lines.join('\r'), { machineId: 'avid-pro6096' });
    const mixed = validateGcode(
      lines.reduce((acc, line, idx) => (idx === 0 ? line : `${acc}${['\n', '\r\n', '\r'][(trial + idx) % 3]}${line}`), ''),
      { machineId: 'avid-pro6096' },
    );

    for (const variant of [crlf, cr, mixed]) {
      assert.equal(variant.parsed.moves.length, lf.parsed.moves.length);
      assert.deepEqual(variant.parsed.bounds, lf.parsed.bounds);
      assert.deepEqual(variant.summary, lf.summary);
      assert.deepEqual(
        variant.issues.map((i) => `${i.id}:${i.severity}:${i.line}`),
        lf.issues.map((i) => `${i.id}:${i.severity}:${i.line}`),
      );
    }
  }
});

test('property: comment scoping handles parens, semicolons inside parens, nested/unclosed/unmatched parens', () => {
  const rand = mulberry32(202);
  const notes = ['check; z', 'tool 1; 0.25in', 'a;b;c', 'feed=90; rapid', '100% safe; ok'];

  for (let i = 0; i < 60; i++) {
    const note = notes[i % notes.length];
    const z = -(2 + rand() * 30).toFixed(2);
    const res = validateGcode(`G21 G90\nG0 Z5\n(${note}) G0 Z${z}\nM5\nM30`, { machineId: 'avid-pro6096' });
    assert.equal(res.parsed.moves.length, 2);
    assert.ok(issueIds(res).has('rapid-plunge'), `semicolon inside parens hid rapid plunge on trial ${i}`);
  }

  for (const line of [')', 'G0 Z5 )', 'G1 X10) F100', '(ok)) G0 Z5']) {
    const stripped = stripCommentsWithErrors(line);
    assert.equal(stripped.error?.reason, 'unmatched-paren', `expected unmatched-paren for "${line}"`);
  }
  const strayRes = validateGcode('G21 G90\nM3 S16000\nG0 Z5 )\nG1 X10 F500\nM5\nM30', { machineId: 'avid-pro6096' });
  assert.equal(strayRes.summary.passed, false);
  assert.ok(issueIds(strayRes).has('parse-error'));

  const nested = stripCommentsWithErrors('((outer) G0 Z-40 )');
  assert.equal(nested.error?.reason, 'nested-paren');
  assert.equal(nested.text, 'G0 Z-40');

  const unclosed = stripCommentsWithErrors('G0 Z5 (missing close');
  assert.equal(unclosed.error?.reason, 'unclosed-paren');
  assert.equal(unclosed.text, 'G0 Z5');
});

test('property: intra-block word order invariance for units, spindle S/M3/M5, and tool changes', () => {
  const s0m5 = validateGcode('G21 G90\nS16000 M3\nG0 Z5\nG1 Z-1 F300\nG0 Z5\nS0 M5\nM30', { machineId: 'avid-pro6096' });
  const m5s0 = validateGcode('G21 G90\nS16000 M3\nG0 Z5\nG1 Z-1 F300\nG0 Z5\nM5 S0\nM30', { machineId: 'avid-pro6096' });
  assert.equal(s0m5.summary.passed, true);
  assert.equal(m5s0.summary.passed, true);
  assert.equal(s0m5.issues.length, 0);
  assert.equal(m5s0.issues.length, 0);

  for (const block of ['S0 M3', 'M3 S0', 'S-100 M3', 'M3 S-100']) {
    const res = validateGcode(`G21 G90\nS16000\n${block}\nG0 Z5\nG1 X10 F300\nM5\nM30`, { machineId: 'avid-pro6096' });
    assert.equal(res.summary.passed, false, `expected failure for ${block}`);
    assert.equal(res.issues.find((i) => i.id === 'rpm-out-of-range')?.severity, 'error');
  }

  const midZero = validateGcode('G21 G90\nS16000 M3\nG0 Z5\nS0\nG1 X10 F300\nM5\nM30', { machineId: 'avid-pro6096' });
  assert.equal(midZero.summary.passed, false);
  assert.equal(midZero.issues.find((i) => i.id === 'rpm-out-of-range')?.severity, 'error');

  const rand = mulberry32(303);
  for (let i = 0; i < 40; i++) {
    const unitCode = i % 2 === 0 ? 'G21' : 'G20';
    const x = (1 + rand() * 10).toFixed(3);
    const y = (1 + rand() * 10).toFixed(3);
    const f = (20 + rand() * 80).toFixed(1);
    const words = [unitCode, 'G1', `X${x}`, `Y${y}`, `F${f}`];
    const perm = [...words];
    for (let k = perm.length - 1; k > 0; k--) {
      const j = Math.floor(rand() * (k + 1));
      [perm[k], perm[j]] = [perm[j], perm[k]];
    }
    const base = parseGcode(`G20 G90\n${words.join(' ')}\nM30`);
    const shuffled = parseGcode(`G20 G90\n${perm.join(' ')}\nM30`);
    assert.equal(shuffled.moves[0].to.x, base.moves[0].to.x);
    assert.equal(shuffled.moves[0].to.y, base.moves[0].to.y);
    assert.equal(shuffled.moves[0].feedMmMin, base.moves[0].feedMmMin);
  }
});

test('property: duplicate words, conflicting modals, missing motion mode, and numeric overflow fail closed', () => {
  const huge = '9'.repeat(320);
  const overflowCases = [
    `G21 G90\nM3 S16000\nG0 Z5\nG1 X-${huge} F100\nM5\nM30`,
    `G21 G90\nM3 S16000\nG0 Z5\nG1 Z-${huge} F3000\nM5\nM30`,
    `G21 G91\nM3 S16000\nG0 X${'9'.repeat(308)}\nG1 X${'9'.repeat(308)} F100\nM5\nM30`,
    `G20 G90\nM3 S16000\nG0 Z1\nG1 X1 F${'9'.repeat(308)}\nM5\nM30`,
    `G20 G90\nM3 S16000\nG0 X0 Y0\nG2 X1 Y0 I${'9'.repeat(308)} J0 F100\nM5\nM30`,
    `G21 G90\nM3 S16000\nG0 X-${'9'.repeat(308)}\nG1 X${'9'.repeat(308)} F100\nM5\nM30`,
    `G21 G90\nT${huge} M6\nM3 S16000\nG0 Z5\nG1 X10 F300\nM5\nM30`,
  ];
  for (const src of overflowCases) {
    const res = validateGcode(src, { machineId: 'avid-pro6096' });
    assert.equal(res.summary.passed, false, `expected overflow fail-closed: ${src.slice(0, 60)}`);
    assert.ok(
      res.parsed.parseErrors.some((e) => e.reason === 'numeric-overflow'),
      `expected numeric-overflow parse-error for: ${src.slice(0, 60)}`,
    );
  }

  const inchOverflow = validateGcode(`G20 G90\nM3 S16000\nG0 Z1\nG1 X${'9'.repeat(308)} F100\nM5\nM30`, { machineId: 'avid-pro6096' });
  assert.equal(inchOverflow.summary.passed, false);
  assert.equal(inchOverflow.parsed.moves.length, 1, 'overflowing move must not emit a phantom move');
  assert.ok(inchOverflow.parsed.parseErrors.some((e) => e.reason === 'numeric-overflow'));

  for (const sciLine of ['G1 X1e-3 F100', 'G1 X1e2 F100', 'G1 X1e308 F100', 'G1 X1 e3 F100']) {
    const res = validateGcode(`G20 G90\nM3 S16000\nG0 Z1\n${sciLine}\nM5\nM30`, { machineId: 'avid-pro6096' });
    assert.equal(res.summary.passed, false, `expected scientific-notation failure for ${sciLine}`);
    assert.ok(
      res.parsed.parseErrors.some((e) => e.reason === 'scientific-notation'),
      `expected scientific-notation parseError for ${sciLine}`,
    );
  }

  const macroRes = validateGcode('G21 G90\nM3 S16000\n#1=5\nG0 Z5\nG1 X10 F300\nM5\nM30', { machineId: 'avid-pro6096' });
  assert.ok(macroRes.parsed.parseErrors.some((e) => e.reason === 'macro-syntax'));

  for (const unmodeled of ['G81 X10 Y10 Z5 R1 F20', 'G83 X10 Y10 Z5 R1 Q1 F20', 'G65 P100', 'M98 P100']) {
    const res = validateGcode(`G21 G90\nM3 S16000\nG0 Z5\n${unmodeled}\nG1 X10 F300\nM5\nM30`, { machineId: 'avid-pro6096' });
    assert.equal(res.summary.passed, false);
    assert.ok(
      res.parsed.parseErrors.some((e) => e.reason === 'unmodeled-code'),
      `expected unmodeled-code for ${unmodeled}`,
    );
  }

  const oCodeRes = validateGcode('G21 G90\nO100\nM3 S16000\nG0 Z5\nG1 X10 F300\nM5\nM30', { machineId: 'avid-pro6096' });
  assert.equal(oCodeRes.summary.passed, false);
  assert.ok(oCodeRes.parsed.parseErrors.some((e) => e.reason === 'subroutine'));

  const cannedNoPosPoison = validateGcode('G21 G90\nM3 S16000\nG0 Z5\nG81 X10 Y10 Z-50 R1 F20\nM5\nM30', { machineId: 'avid-pro6096' });
  assert.equal(cannedNoPosPoison.summary.passed, false);
  assert.equal(cannedNoPosPoison.parsed.moves.length, 1);

  for (const word of ['A90', 'B45', 'C10', 'U5', 'V5', 'W5']) {
    const res = validateGcode(`G21 G90\nM3 S16000\nG0 Z5\nG1 X10 ${word} F300\nM5\nM30`, { machineId: 'avid-pro6096' });
    assert.equal(res.summary.passed, false, `expected unmodeled-axis error for ${word}`);
    assert.ok(res.parsed.parseErrors.some((e) => e.reason === 'unmodeled-axis'));
  }
  const standaloneE = validateGcode('G21 G90\nM3 S16000\nG0 Z5\nE10\nG1 X10 F300\nM5\nM30', { machineId: 'avid-pro6096' });
  assert.equal(standaloneE.summary.passed, false);
  assert.ok(standaloneE.parsed.parseErrors.some((e) => e.reason === 'unmodeled-axis'));

  const multiOffset = validateGcode('G21 G90 G54\nM3 S16000\nG0 Z5\nG55\nG1 X10 F300\nM5\nM30', { machineId: 'avid-pro6096' });
  assert.equal(multiOffset.summary.passed, false);
  assert.ok(issueIds(multiOffset).has('parse-error'));

  for (const bareLine of [
    'X100 Y100 Z-50 F1000',
    'I5 J5',
    'R5',
    'G54 X100 Y100 Z-50',
    'G17 X100 Z-50',
    'G43 H1 Z-50',
    'G4 P1 X10',
    'G-28 Z-50',
  ]) {
    const noMode = validateGcode(`G21 G90\nM3 S16000\n${bareLine}\nG0 Z5\nM5\nM30`, { machineId: 'avid-pro6096' });
    assert.equal(noMode.summary.passed, false, `expected missing-motion-mode for "${bareLine}"`);
    assert.equal(noMode.parsed.parseErrors[0]?.reason, 'missing-motion-mode');
  }

  for (const preamble of [
    'G28 G91 Z0.',
    'G28 G90 Z50',
    'G28.1 Z0',
    'G30 Z0',
    'G30.1 Z0',
    'G53 Z0',
    'G53 G0 Z0',
    'G92 X0 Y0 Z0',
    'G92.1 X0',
    'G10 L20 P1 X0 Y0 Z0',
    'G52 X0 Y0',
  ]) {
    const res = validateGcode(`G21 G90\n${preamble}\nG90\nM3 S16000\nG0 Z5\nG1 X10 F300\nM5\nM30`, { machineId: 'avid-pro6096' });
    assert.equal(res.summary.passed, true, `expected non-modal preamble "${preamble}" to pass, got ${JSON.stringify(res.issues)}`);
    assert.equal(res.parsed.parseErrors.length, 0);
  }

  const badBlocks = [
    'G0 X1 X2',
    'G0 Y1 Y2',
    'G0 Z-30 Z5',
    'G2 X10 Y0 I5 I10 J0 F100',
    'G2 X10 Y0 I5 J0 J1 F100',
    'G18 G2 X10 Z0 I5 K0 K1 F100',
    'G2 X10 Y0 R5 R50 F100',
    'G1 X10 F30 F3000',
    'M3 S16000 S0',
    'G20 G21 G0 Z5',
    'G90 G91 G0 Z5',
    'G90.1 G91.1 G0 Z5',
    'G17 G18 G0 Z5',
    'G0 G1 X10 F100',
    'M3 M5',
  ];
  for (const block of badBlocks) {
    const res = validateGcode(`G21 G90\nM3 S16000\nG0 Z5\n${block}\nM5\nM30`, { machineId: 'avid-pro6096' });
    assert.equal(res.summary.passed, false, `expected fail-closed for block: ${block}`);
    assert.ok(issueIds(res).has('parse-error'), `expected parse-error for block: ${block}`);
  }
});

test('property: coordinate-frame shifts, same-block non-modal codes, and G10 machine-origin writes fail closed', () => {
  const wrap = (body) => `G21 G90\nM3 S16000\nG0 Z5\n${body}\nM5\nM30`;
  const reasons = (res) => res.parsed.parseErrors.map((e) => e.reason);

  for (const shift of ['G92 Z45', 'G92 Z50', 'G10 L20 P1 Z50', 'G10 L2 P1 X0 Y0 Z-0.001', 'G52 Z-50', 'G92.1 X5']) {
    for (const src of [
      `G21 G90\n${shift}\nM3 S16000\nG0 Z5\nG1 X10 F300\nM5\nM30`,
      wrap(`G1 X10 F300\n${shift}\nG1 X20`),
    ]) {
      const res = validateGcode(src, { machineId: 'avid-pro6096' });
      assert.equal(res.summary.passed, false, `expected frame shift "${shift}" to fail closed`);
      assert.ok(reasons(res).includes('coordinate-frame'), `expected coordinate-frame for "${shift}"`);
    }
  }

  for (const rezero of ['G92 X0', 'G92 X0 Y0 Z0', 'G10 L20 P1 X0 Y0 Z0', 'G52 X0 Y0', 'G92.1', 'G92.2', 'G92.3']) {
    const res = validateGcode(wrap(`G0 X700\n${rezero}\nG0 X700`), { machineId: 'xcarve' });
    assert.equal(res.summary.passed, false, `expected mid-program "${rezero}" to fail closed`);
    assert.ok(reasons(res).includes('coordinate-frame'));
  }

  for (const block of [
    'G92 G28 X10', 'G28 G92 X10', 'G92 Z50 G53', 'G53 G92 Z50', 'G52 G53 X10 Y10', 'G10 G28 L2 P1 X10',
    'G92 G28.1 X10', 'G28 G30 Z0', 'G53 G28 G91 Z0',
  ]) {
    for (const src of [wrap(block), `G21 G90\n${block}\nM3 S16000\nG0 Z5\nG1 X10 F300\nM5\nM30`]) {
      const res = validateGcode(src, { machineId: 'avid-pro6096' });
      assert.equal(res.summary.passed, false, `expected multi-code block "${block}" to fail closed`);
      assert.ok(reasons(res).includes('coordinate-frame'), `expected coordinate-frame for "${block}"`);
    }
  }

  for (const block of ['G10 L2 P1 X0 Y0 Z0', 'G10 P1 X0 Y0 Z0', 'G10 L20 L2 P1 X0 Y0 Z0', 'G10 L1 P1 Z0', 'G10 L20.5 P1 X0']) {
    const res = validateGcode(`G21 G90\n${block}\nM3 S16000\nG0 Z5\nG1 X10 F300\nM5\nM30`, { machineId: 'avid-pro6096' });
    assert.equal(res.summary.passed, false, `expected "${block}" to fail closed`);
    assert.ok(reasons(res).includes('coordinate-frame'), `expected coordinate-frame for "${block}"`);
  }
});

test('property: G28/G30 waypoints are simulated as rapids and G53 machine moves fail closed unless they are safe retracts', () => {
  const wrap = (body) => `G21 G90\nM3 S16000\nG0 Z5\n${body}\nM5\nM30`;
  const lint = (src) => validateGcode(src, { machineId: 'avid-pro6096', thicknessMm: 18 });
  const reasons = (res) => res.parsed.parseErrors.map((e) => e.reason);

  for (const block of ['G28 Z-40', 'G28 X50 Y50 Z-40', 'G30 Z-40', 'G28 G91 Z-500', 'G30 G91 Z-6', 'G28 Z-200']) {
    for (const src of [wrap(`G0 X10 Y10\n${block}`), `G21 G90\n${block}\nM3 S16000\nG0 Z5\nG0 X0 Y0\nG1 X10 F300\nM5\nM30`]) {
      const res = lint(src);
      assert.equal(res.summary.passed, false, `expected hazardous waypoint "${block}" to fail closed`);
      assert.ok(issueIds(res).has('rapid-plunge'), `expected rapid-plunge for waypoint "${block}"`);
      assert.ok(res.parsed.moves.some((m) => m.type === 'G0' && m.to.z < 0), `waypoint "${block}" was not simulated`);
    }
  }
  const sideways = lint(wrap('G1 Z-3 F300\nG28 X50 Y50\nG0 Z5\nG0 X0 Y0'));
  assert.ok(issueIds(sideways).has('rapid-into-stock'), 'G28 XY waypoint below stock top must raise rapid-into-stock');
  const farWaypoint = validateGcode(wrap('G28 X900 Z5'), { machineId: 'xcarve' });
  assert.ok(issueIds(farWaypoint).has('travel-exceeded'), 'G28 waypoint must count toward travel bounds');

  for (const block of [
    'G53 G0 Z-500', 'G53 G0 Z-150', 'G53 Z-200', 'G53 G0 Z-0.001', 'G53 G1 Z-40 F100', 'G53 G1 X300 F100',
    'G53 G1 Z-50 F100', 'G53 G1 Z0 F100', 'G53 G2 X10 Y0 F100', 'G53 G0 X0 Y0', 'G53 G91 G0 Z0',
    'M5\nG53 G3 Z0 F100',
  ]) {
    const res = lint(wrap(`${block}\nG90 G0 Z5`));
    assert.equal(res.summary.passed, false, `expected "${block}" to fail closed`);
    assert.ok(reasons(res).includes('coordinate-frame'), `expected coordinate-frame for "${block}"`);
    assert.equal(res.parsed.moves.length, 2, `"${block}" must not be simulated as a work-coordinate move`);
  }
  const modalFeed = lint(wrap('G1 X10 F300\nG53 Z0\nG0 Z5'));
  assert.ok(reasons(modalFeed).includes('coordinate-frame'), 'G53 under a modal G1 is a machine-coordinate feed move');

  const staleZ = lint(wrap('G53 G0 Z-150\nG1 X300 F2000'));
  assert.equal(staleZ.summary.passed, false);
  for (const retract of ['G53 G0 Z0', 'G53 Z0', 'G28 G91 Z0.', 'G28 Z5', 'G30 G91 Z0']) {
    const cutAfter = lint(wrap(`${retract}\nG90\nG1 X300 F2000`));
    assert.equal(cutAfter.summary.passed, false, `expected a cut after "${retract}" without re-establishing Z to fail closed`);
    assert.ok(reasons(cutAfter).includes('unknown-position'), `expected unknown-position after "${retract}"`);
    assert.equal(cutAfter.parsed.moves.some((m) => m.type === 'G1'), false, `cut after "${retract}" must not be simulated`);

    const arcAfter = lint(wrap(`${retract}\nG90\nG2 X10 Y0 I5 J0 F300`));
    assert.ok(reasons(arcAfter).includes('unknown-position'), `expected unknown-position for an arc after "${retract}"`);

    const reestablished = lint(wrap(`G0 X0 Y0\nG1 Z-3 F300\nG1 X10\nG0 ${retract}\nG90 G0 X20 Y20\nG0 Z5\nG1 Z-3 F300\nG1 X30\nG0 Z5`));
    assert.equal(reestablished.summary.passed, true, `expected "${retract}" then absolute G0 to pass, got ${JSON.stringify(reestablished.issues)}`);
  }
  const incrementalAfter = lint(wrap('G53 G0 Z0\nG91 G0 Z-10\nG90'));
  assert.ok(reasons(incrementalAfter).includes('unknown-position'), 'incremental move from an unknown axis must fail closed');
  const zeroIncrement = lint(wrap('G53 G0 Z0\nG91 G0 Z0\nG90 G1 X10 F300'));
  assert.ok(reasons(zeroIncrement).includes('unknown-position'), 'a zero incremental move must not re-establish an unknown axis');
  assert.equal(parseGcode(wrap('G28.1 Z-40\nG30.1 Z-40')).moves.length, 1, 'G28.1/G30.1 store a reference and must not be simulated as moves');

  for (const store of ['G28.1', 'G30.1', 'G28.1 Z0', 'G30.1 X0 Y0 Z0']) {
    const midCut = lint(`G21 G90\nM3 S16000\nG0 Z5\nG1 Z-10 F300\n${store}\nG0 X200 Y200\nG0 Z5\nM5\nM30`);
    assert.equal(midCut.summary.passed, false, `expected mid-program "${store}" to fail closed`);
    assert.ok(reasons(midCut).includes('coordinate-frame'), `expected coordinate-frame for mid-program "${store}"`);
    assert.ok(issueIds(midCut).has('rapid-into-stock'), `"${store}" must not lift the simulated Z out of the cut`);
    assert.deepEqual(midCut.parsed.moves.find((m) => m.to.x === 200).from, { x: 0, y: 0, z: -10 });
  }
  for (const store of ['G28.1 Z5', 'G30.1 X-1', 'G28.1 Z-40']) {
    const res = lint(`G21 G90\n${store}\nM3 S16000\nG0 Z5\nG1 X10 F300\nM5\nM30`);
    assert.ok(reasons(res).includes('coordinate-frame'), `expected non-zero "${store}" preamble to fail closed`);
  }
  for (const store of ['G28.1', 'G30.1', 'G28.1 Z0', 'G30.1 X0 Y0 Z0']) {
    const res = lint(`G21 G90\n${store}\nM3 S16000\nG0 Z5\nG1 X10 F300\nM5\nM30`);
    assert.equal(res.summary.passed, true, `expected zero "${store}" preamble to pass and leave the position known, got ${JSON.stringify(res.issues)}`);
  }

  const setups = [
    { name: 'top', opts: { machineId: 'avid-pro6096', zZero: 'top', thicknessMm: 18 }, safe: 5, buried: -3 },
    { name: 'spoilboard', opts: { machineId: 'avid-pro6096', zZero: 'spoilboard', thicknessMm: 18 }, safe: 25, buried: 5 },
  ];
  for (const { name, opts, safe, buried } of setups) {
    const cutThen = (tail) => `G21 G90\nM3 S16000\nG0 Z${safe}\nG0 X10 Y10\nG1 Z${buried} F100\n${tail}\nM30`;
    for (const lateral of [
      'M5\nG53 G0 X100 Y100', 'M5\nG53 G0 X0', 'M5\nG53 G0 Y0 Z0', 'M5\nG91 G28 X0 Y0\nG90', 'M5\nG91 G28 X0 Y0 Z0\nG90',
      'M5\nG28', 'M5\nG30', 'M5\nG91 G30 Y0\nG90', 'G28', 'G91 G28 X0 Y0\nG90\nM5',
    ]) {
      const res = validateGcode(cutThen(lateral), opts);
      assert.equal(res.summary.passed, false, `[${name}] expected buried lateral homing "${lateral}" to fail closed`);
      assert.ok(issueIds(res).has('rapid-into-stock'), `[${name}] expected rapid-into-stock for "${lateral}", got ${JSON.stringify(res.issues)}`);
      assert.equal(res.parsed.machineRapids.at(-1).zMm, buried);
    }
    for (const safeTail of [
      `G0 Z${safe}\nM5\nG53 G0 X0 Y0`,
      `G0 Z${safe}\nM5\nG28`,
      `G0 Z${safe}\nM5\nG91 G28 X0 Y0\nG90`,
      `G0 Z${safe}\nM5\nG28 X10 Y10 Z${safe}`,
      'G53 G0 Z0\nM5\nG53 G0 X0 Y0',
      'G28 G91 Z0.\nG90\nM5\nG28 G91 X0. Y0.\nG90',
      'G28 G91 Z0.\nG90\nM5',
      'G91 G30 Z0\nG90\nM5\nG30',
    ]) {
      const res = validateGcode(cutThen(safeTail), opts);
      assert.equal(res.summary.passed, true, `[${name}] expected retract-first tail "${safeTail}" to pass, got ${JSON.stringify(res.issues)}`);
    }
    const waypointLift = validateGcode(cutThen(`M5\nG28 Z${safe}`), opts);
    assert.equal(waypointLift.parsed.machineRapids.length, 0, `[${name}] a Z-only G28 has no lateral leg`);
  }
  const homedXy = lint(wrap('M5\nG53 G0 X0 Y0\nM3 S16000\nG1 Z-3 F300'));
  assert.ok(reasons(homedXy).includes('unknown-position'), 'a plunge at unknown X/Y must fail closed');

  const before = parseGcode(wrap('G0 X10 Y10\nG1 Z-3 F300'));
  const after = parseGcode(wrap('G0 X10 Y10\nG1 Z-3 F300\nG53 G0 Z0\nG0 X20'));
  assert.deepEqual(before.moves.at(-1).to, { x: 10, y: 10, z: -3 });
  assert.deepEqual(after.moves[before.moves.length - 1].to, { x: 10, y: 10, z: -3 }, 'earlier moves must keep their own end point');
  assert.deepEqual(after.moves.at(-1).from, { x: 10, y: 10, z: 5 }, 'a rapid after a Z retract runs at the highest Z seen, not the stale cut depth');
  assert.equal(after.bounds.maxZ, before.bounds.maxZ, 'machine-coordinate retracts must not widen work bounds');

  for (const program of [
    'G21 G90\nG28 G91 Z0.\nG90\nM3 S16000\nG0 X0 Y0\nG0 Z5\nG1 Z-3 F300\nG1 X10\nG0 Z5\nM5\nG28 G91 Z0.\nG90\nG28 G91 X0. Y0.\nG90\nM30',
    'G21 G90\nG53 G0 Z0\nM3 S16000\nG0 X0 Y0\nG0 Z5\nG1 Z-3 F300\nG1 X10\nG53 G0 Z0\nM5\nG53 G0 X0 Y0\nM30',
    'G21 G90\nG53 Z0\nM3 S16000\nG0 X0 Y0 Z5\nG1 Z-3 F300\nG1 X10\nG0 Z5\nG53 G0 Z0\nG0 X0 Y0\nM5\nM30',
    'G21 G90\nG28 G90 Z50\nM3 S16000\nG0 X0 Y0\nG0 Z5\nG1 Z-3 F300\nG0 Z5\nM5\nG30 G91 Z0\nM30',
  ]) {
    const res = lint(program);
    assert.equal(res.summary.passed, true, `expected post-processor header/footer to pass, got ${JSON.stringify(res.issues)}`);
    assert.equal(res.summary.warnings, 0);
  }
});

test('property: unknown dotted codes, unmodeled modes, and multi-WCS programs fail closed', () => {
  const wrap = (body) => `G21 G90\nM3 S16000\nG0 Z5\n${body}\nM5\nM30`;
  const reasons = (res) => res.parsed.parseErrors.map((e) => e.reason);

  for (const block of ['G53.9 Z-500', 'G28.5 Z0', 'G92.4 X0', 'G10.1 X0', 'G52.2 X0', 'G30.2 Z0', 'G55.5', 'G59.9']) {
    for (const src of [wrap(block), `G21 G90\n${block}\nM3 S16000\nG0 Z5\nG1 X10 F300\nM5\nM30`]) {
      const res = validateGcode(src, { machineId: 'avid-pro6096' });
      assert.equal(res.summary.passed, false, `expected unknown dotted code "${block}" to fail closed`);
      assert.ok(reasons(res).includes('unmodeled-code'), `expected unmodeled-code for "${block}"`);
    }
  }
  const dottedInMotion = parseGcode(wrap('G53.9 Z-500'));
  assert.equal(dottedInMotion.moves.length, 1, 'G53.9 must not run as a work-coordinate move');

  for (const block of ['G53 I999 R999', 'G28 R5', 'G92 X0 I1', 'G10 L1 P1 R3']) {
    for (const src of [wrap(block), `G21 G90\n${block}\nM3 S16000\nG0 Z5\nG1 X10 F300\nM5\nM30`]) {
      const res = validateGcode(src, { machineId: 'avid-pro6096' });
      assert.equal(res.summary.passed, false, `expected arc words on "${block}" to fail closed`);
      assert.ok(reasons(res).includes('coordinate-frame'), `expected coordinate-frame for "${block}"`);
    }
  }

  for (const mode of ['G93', 'G95', 'G51 X2 Y2 Z2', 'G51', 'G68 X0 Y0 R45', 'G68']) {
    const res = validateGcode(`G21 G90\n${mode}\nM3 S16000\nG0 Z5\nG1 X10 F300\nM5\nM30`, { machineId: 'avid-pro6096' });
    assert.equal(res.summary.passed, false, `expected unmodeled mode "${mode}" to fail closed`);
    assert.ok(reasons(res).includes('unmodeled-mode'), `expected unmodeled-mode for "${mode}"`);
  }

  for (const code of ['G52 X0 Y0', 'G54.1 P1']) {
    const src = `G21 G90\n${code}\nM3 S16000\nG0 Z5\nG1 X10 F300\nM5\nM30`;
    assert.equal(validateGcode(src, { machineId: 'avid-pro6096' }).summary.passed, true, `${code} should pass on Mach4`);
    const grbl = validateGcode(src, { machineId: 'xcarve' });
    assert.ok(issueIds(grbl).has('controller-unsupported'), `${code} should be unsupported on GRBL`);
  }

  const multiWcs = (src) => validateGcode(src, { machineId: 'avid-pro6096' });
  const implicitDefault = multiWcs('G21 G90\nM3 S16000\nG0 Z5\nG1 X10 F300\nG55\nG1 X20\nM5\nM30');
  assert.deepEqual(implicitDefault.parsed.workOffsets, ['G54', 'G55']);
  assert.equal(implicitDefault.summary.passed, false);
  assert.match(implicitDefault.issues.find((i) => i.id === 'parse-error').message, /multiple work coordinate offsets \(G54, G55\)/);

  const explicitSingle = multiWcs('G21 G90 G55\nM3 S16000\nG0 Z5\nG1 X10 F300\nM5\nM30');
  assert.deepEqual(explicitSingle.parsed.workOffsets, ['G55']);
  assert.equal(explicitSingle.summary.passed, true);
  assert.deepEqual(parseGcode('G21 G90\nM3 S16000').workOffsets, [], 'no motion must not invent an implicit work offset');
  assert.deepEqual(parseGcode('G21 G90\nG0 Z5').workOffsets, ['G54']);

  const extendedSwitch = multiWcs('G21 G90 G54.1 P1\nM3 S16000\nG0 Z5\nG1 X10 F300\nG54.1 P2\nG1 X20\nM5\nM30');
  assert.deepEqual(extendedSwitch.parsed.workOffsets, ['G54.1 P1', 'G54.1 P2']);
  assert.equal(extendedSwitch.summary.passed, false);
  const extendedSame = multiWcs('G21 G90 G54.1 P7\nM3 S16000\nG0 Z5\nG1 X10 F300\nG54.1 P7\nG1 X20\nM5\nM30');
  assert.deepEqual(extendedSame.parsed.workOffsets, ['G54.1 P7']);
  assert.equal(extendedSame.summary.passed, true);
  assert.equal(multiWcs('G21 G90 G54.1 P300\nM3 S16000\nG0 Z5\nG1 X10 F300\nM5\nM30').summary.passed, true);

  const legacySwitch = multiWcs('G21 G90 G59 P7\nM3 S16000\nG0 Z5\nG1 X10 F300\nG59 P8\nG1 X20\nM5\nM30');
  assert.deepEqual(legacySwitch.parsed.workOffsets, ['G59 P7', 'G59 P8']);
  assert.equal(legacySwitch.summary.passed, false);
  const legacyVsPlain = multiWcs('G21 G90 G59\nM3 S16000\nG0 Z5\nG1 X10 F300\nG59 P7\nG1 X20\nM5\nM30');
  assert.deepEqual(legacyVsPlain.parsed.workOffsets, ['G59', 'G59 P7']);
  assert.equal(legacyVsPlain.summary.passed, false);
  const legacySame = multiWcs('G21 G90 G59 P7\nM3 S16000\nG0 Z5\nG1 X10 F300\nG59 P7\nG1 X20\nM5\nM30');
  assert.deepEqual(legacySame.parsed.workOffsets, ['G59 P7']);
  assert.equal(legacySame.summary.passed, true);

  const grblSrc = (select) => `G21 G90 ${select}\nM3 S16000\nG0 Z5\nG1 X10 F300\nM5\nM30`;
  for (const select of ['G59.1', 'G59.2', 'G59.3', 'G59 P7', 'G54.1 P1']) {
    assert.equal(multiWcs(grblSrc(select)).summary.passed, true, `${select} should pass on Mach4`);
    const grbl = validateGcode(grblSrc(select), { machineId: 'xcarve' });
    assert.equal(grbl.summary.passed, false, `${select} must fail on GRBL`);
    assert.ok(issueIds(grbl).has('controller-unsupported'), `${select} should be unsupported on GRBL`);
  }
  assert.equal(parseGcode(grblSrc('G54.1 P1')).codes.some((c) => c.code === 'G59 P'), false, 'only G59 is reported as a P-qualified G59');
  for (const select of ['G54', 'G59']) {
    assert.equal(validateGcode(grblSrc(select), { machineId: 'xcarve' }).summary.passed, true, `${select} is native GRBL`);
  }

  for (const badP of [
    'G54.1', 'G54.1 P0', 'G54.1 P1.5', 'G54.1 P-1', 'G54.1 P301', 'G54.1 P1 P2',
    'G59 P0', 'G59 P7.5', 'G59 P301', 'G59 P7 P8', 'G54 P1', 'G55 P2', 'G59.1 P1',
  ]) {
    const res = multiWcs(`G21 G90 ${badP}\nM3 S16000\nG0 Z5\nG1 X10 F300\nM5\nM30`);
    assert.equal(res.summary.passed, false, `expected "${badP}" to fail closed`);
    assert.ok(reasons(res).includes('invalid-work-offset'), `expected invalid-work-offset for "${badP}"`);
  }
});

test('property: explicitly supplied invalid setup options raise invalid-setup while checks stay finite', () => {
  const src = 'G21 G90\nM3 S16000\nG0 Z5\nG1 Z-100 F300\nM5\nT2 M6\nM30';
  const invalidCases = [
    { thicknessMm: Infinity },
    { thicknessMm: Number.NaN },
    { thicknessMm: 0 },
    { thicknessMm: -5 },
    { thicknessMm: '18' },
    { thicknessMm: null },
    { spoilboardAllowanceMm: Infinity },
    { spoilboardAllowanceMm: -0.1 },
    { spoilboardAllowanceMm: '0.5' },
    { safeZMm: Infinity },
    { safeZMm: -1 },
    { safeZMm: null },
    { thicknessMm: Object.create(null) },
    { spoilboardAllowanceMm: Object.create(null) },
    { safeZMm: Object.create(null) },
    { thicknessMm: { toString() { throw new Error('hostile'); } } },
    { safeZMm: Symbol('z') },
    { thicknessMm: 1e308, spoilboardAllowanceMm: 1e308 },
    { zZero: 'spoilboard', thicknessMm: 1e308, safeZMm: 1e308 },
  ];
  for (const extra of invalidCases) {
    const res = validateGcode(src, { machineId: 'avid-pro6096', ...extra });
    const setup = res.issues.filter((i) => i.id === 'invalid-setup');
    assert.equal(setup.length, 1, `expected one invalid-setup issue for options with keys ${Object.keys(extra)}`);
    assert.equal(setup[0].severity, 'error');
    assert.equal(res.summary.passed, false);
    assert.ok(Number.isFinite(res.maxCutDepthLimitMm) && Number.isFinite(res.stockTopMm) && Number.isFinite(res.stockBottomMm));
    for (const issue of res.issues.filter((i) => i.id !== 'invalid-setup')) {
      assert.ok(!/Infinity|NaN/.test(issue.message), `non-finite text leaked into ${issue.id}: ${issue.message}`);
    }
  }

  const safeOverflow = validateGcode(src, { machineId: 'avid-pro6096', zZero: 'spoilboard', thicknessMm: 1e308, safeZMm: 1e308 });
  assert.match(safeOverflow.issues.find((i) => i.id === 'invalid-setup').message, /thicknessMm \+ safeZMm \(overflow\)/);
  assert.equal(safeOverflow.stockTopMm, 1e308);
  const tcWarn = safeOverflow.issues.find((i) => i.id === 'unsafe-tool-change');
  assert.ok(tcWarn, 'tool change below the fallback safe clearance must still warn');
  assert.ok(!/Infinity|NaN/.test(tcWarn.message + tcWarn.fix), `non-finite safe clearance leaked: ${tcWarn.message}`);

  const depthOverflow = validateGcode(src, { machineId: 'avid-pro6096', thicknessMm: 1e308, spoilboardAllowanceMm: 1e308 });
  assert.match(depthOverflow.issues.find((i) => i.id === 'invalid-setup').message, /thicknessMm \+ spoilboardAllowanceMm \(overflow\)/);
  assert.ok(issueIds(depthOverflow).has('spoilboard-gouge'));

  for (const okOpts of [undefined, {}, { thicknessMm: 18, spoilboardAllowanceMm: 0, safeZMm: 0 }, { thicknessMm: undefined }]) {
    const res = validateGcode('G21 G90\nM3 S16000\nG0 Z5\nG1 X10 F300\nM5\nM30', okOpts);
    assert.ok(!issueIds(res).has('invalid-setup'), `unexpected invalid-setup for ${JSON.stringify(okOpts)}`);
    assert.equal(res.summary.passed, true);
  }

  for (const badOptions of [null, 5, 'opts']) {
    const parsed = parseGcode('G21 G90\nG0 X10 Y10 Z5', badOptions);
    assert.equal(parsed.moves.length, 1);
    assert.equal(parsed.detectedUnits, 'mm');
    assert.ok(Number.isFinite(parsed.estimatedMinutes) && parsed.estimatedMinutes > 0);
  }
  assert.equal(parseGcode('G0 X1', null).moves[0].to.x, 1, 'null options must fall back to millimetres');
});

test('property: adversarial fuzzer never throws or produces non-finite bounds/metrics across 250 random programs', () => {
  const rand = mulberry32(404);
  const vocab = [
    'G0', 'G1', 'G2', 'G3', 'G17', 'G18', 'G19', 'G20', 'G21', 'G90', 'G91', 'G90.1', 'G91.1',
    'M3', 'M4', 'M5', 'M6', 'M30', 'M2', 'G81', 'G65', 'O100', 'T1',
    'X0', 'X10', 'X-50', `X-${'9'.repeat(315)}`, `X${'9'.repeat(308)}`, 'Y10', 'Z5', 'Z-25',
    'I5', 'J-5', 'K5', 'R0', 'R5', 'R-5', 'F0', 'F-10', 'F100', 'F5000', 'S0', 'S-100', 'S16000',
    '(ok)', '(semi;ok)', '((nested))', '(unclosed', ')', '; cmt', '#1=5', '\0', '%', 'BOGUS',
  ];
  const eols = ['\n', '\r\n', '\r'];

  for (let i = 0; i < 250; i++) {
    const lines = [];
    const lineCount = 1 + Math.floor(rand() * 10);
    for (let l = 0; l < lineCount; l++) {
      const ws = [];
      const wCount = 1 + Math.floor(rand() * 5);
      for (let w = 0; w < wCount; w++) ws.push(vocab[Math.floor(rand() * vocab.length)]);
      lines.push(ws.join(' '));
    }
    const res = validateGcode(lines.join(eols[i % 3]), {
      machineId: i % 2 === 0 ? 'avid-pro6096' : 'xcarve',
      zZero: i % 3 === 0 ? 'spoilboard' : 'top',
      thicknessMm: i % 11 === 0 ? Infinity : 18,
      spoilboardAllowanceMm: i % 13 === 0 ? Infinity : 0.5,
      safeZMm: i % 17 === 0 ? Infinity : 6,
    });
    const p = res.parsed;
    assert.ok(Number.isFinite(p.cutDistanceMm));
    assert.ok(Number.isFinite(p.rapidDistanceMm));
    assert.ok(Number.isFinite(p.estimatedMinutes));
    if (p.bounds) {
      for (const k of ['minX', 'maxX', 'minY', 'maxY', 'minZ', 'maxZ']) {
        assert.ok(Number.isFinite(p.bounds[k]), `non-finite bounds.${k}`);
      }
    }
    for (const m of p.moves) {
      assert.ok(Number.isFinite(m.minZ) && Number.isFinite(m.maxDownwardRatio) && Number.isFinite(m.lengthMm));
    }
  }
});

test('property: analytic G17/G18/G19 arc bounds, minZ, lengthMm, and maxDownwardRatio match numerical oracle across 240 arcs', () => {
  const rand = mulberry32(505);
  const planes = [
    { code: 'G17', name: 'XY', u: 'x', v: 'y', w: 'z', offU: 'I', offV: 'J' },
    { code: 'G18', name: 'XZ', u: 'z', v: 'x', w: 'y', offU: 'K', offV: 'I' },
    { code: 'G19', name: 'YZ', u: 'y', v: 'z', w: 'x', offU: 'J', offV: 'K' },
  ];

  let checked = 0;
  for (let trial = 0; trial < 240; trial++) {
    const plane = planes[trial % 3];
    const cw = rand() < 0.5;
    const cmd = cw ? 'G2' : 'G3';
    const incDist = rand() < 0.35;
    const absArc = rand() < 0.3;
    const useR = !absArc && rand() < 0.35;
    const fullCircle = !useR && rand() < 0.25;

    const cu = (rand() - 0.5) * 60;
    const cv = (rand() - 0.5) * 60;
    const r = 2 + rand() * 25;
    const a0 = (rand() - 0.5) * Math.PI * 2;
    const sweepMag = fullCircle ? Math.PI * 2 : (0.15 + rand() * (Math.PI * 1.8));
    if (useR && Math.abs(sweepMag - Math.PI) < 0.08) continue;
    const sweep = cw ? -sweepMag : sweepMag;
    const a1 = a0 + sweep;
    const fw = (rand() - 0.5) * 20;
    const tw = fw + (rand() < 0.45 ? 0 : (rand() - 0.5) * 20);

    const fu = cu + r * Math.cos(a0);
    const fv = cv + r * Math.sin(a0);
    const tu = fullCircle ? fu : cu + r * Math.cos(a1);
    const tv = fullCircle ? fv : cv + r * Math.sin(a1);

    const from = { [plane.u]: fu, [plane.v]: fv, [plane.w]: fw };
    const to = { [plane.u]: tu, [plane.v]: tv, [plane.w]: tw };

    const coordStr = incDist
      ? `X${(to.x - from.x).toFixed(6)} Y${(to.y - from.y).toFixed(6)} Z${(to.z - from.z).toFixed(6)}`
      : `X${to.x.toFixed(6)} Y${to.y.toFixed(6)} Z${to.z.toFixed(6)}`;

    let arcLine;
    if (useR) {
      const rVal = sweepMag > Math.PI ? -r : r;
      arcLine = `${cmd} ${coordStr} R${rVal.toFixed(6)} F100`;
    } else {
      const offU = absArc ? cu : cu - fu;
      const offV = absArc ? cv : cv - fv;
      arcLine = `${cmd} ${coordStr} ${plane.offU}${offU.toFixed(6)} ${plane.offV}${offV.toFixed(6)} F100`;
    }

    const gcode = [
      'G21 G90',
      plane.code,
      absArc ? 'G90.1' : 'G91.1',
      `G0 X${from.x.toFixed(6)} Y${from.y.toFixed(6)} Z${from.z.toFixed(6)}`,
      incDist ? 'G91' : 'G90',
      arcLine,
      'M30',
    ].join('\n');

    const parsed = parseGcode(gcode);
    assert.equal(parsed.arcErrors.length, 0, `unexpected arc error on trial ${trial}: ${JSON.stringify(parsed.arcErrors)}`);
    const move = parsed.moves[1];

    const N = 2000;
    let numMinX = Infinity, numMaxX = -Infinity;
    let numMinY = Infinity, numMaxY = -Infinity;
    let numMinZ = Infinity, numMaxZ = -Infinity;
    let numMaxDown = 0;
    let prev = null;
    for (let s = 0; s <= N; s++) {
      const t = s / N;
      const a = a0 + sweep * t;
      const pt = {
        [plane.u]: cu + r * Math.cos(a),
        [plane.v]: cv + r * Math.sin(a),
        [plane.w]: fw + (tw - fw) * t,
      };
      if (pt.x < numMinX) numMinX = pt.x;
      if (pt.x > numMaxX) numMaxX = pt.x;
      if (pt.y < numMinY) numMinY = pt.y;
      if (pt.y > numMaxY) numMaxY = pt.y;
      if (pt.z < numMinZ) numMinZ = pt.z;
      if (pt.z > numMaxZ) numMaxZ = pt.z;
      if (prev) {
        const dz = pt.z - prev.z;
        const ds = Math.hypot(pt.x - prev.x, pt.y - prev.y, dz);
        if (dz < 0 && ds > 1e-12) {
          const ratio = -dz / ds;
          if (ratio > numMaxDown) numMaxDown = ratio;
        }
      }
      prev = pt;
    }

    const expectedLen = Math.hypot(Math.abs(sweep) * r, tw - fw);
    assert.ok(Math.abs(move.lengthMm - expectedLen) < 0.05, `lengthMm mismatch trial ${trial}`);
    assert.ok(Math.abs(move.minZ - numMinZ) < 0.02, `minZ mismatch trial ${trial}: ${move.minZ} vs ${numMinZ}`);
    assert.ok(
      Math.abs(move.maxDownwardRatio - numMaxDown) < 0.015,
      `maxDownwardRatio mismatch trial ${trial} (${plane.name} ${cmd}): ${move.maxDownwardRatio} vs ${numMaxDown}`,
    );
    assert.ok(parsed.cutBounds.minX <= numMinX + 0.02 && parsed.cutBounds.maxX >= numMaxX - 0.02);
    assert.ok(parsed.cutBounds.minY <= numMinY + 0.02 && parsed.cutBounds.maxY >= numMaxY - 0.02);
    assert.ok(parsed.cutBounds.minZ <= numMinZ + 0.02 && parsed.cutBounds.maxZ >= numMaxZ - 0.02);
    checked++;
  }
  assert.ok(checked >= 200);
});

test('property: arc validation rejects R0 on short chords, conflicting R+I/J/K, zero-chord R, and mismatch across planes', () => {
  const shortR0 = parseGcode('G21 G90\nG0 X0 Y0\nG2 X0.02 Y0 R0 F100\nM30');
  assert.equal(shortR0.arcErrors[0]?.reason, 'zero-radius');

  for (const [plane, off] of [['G17', 'I5 J0'], ['G17', 'K3'], ['G18', 'I5 K0'], ['G19', 'J5 K0']]) {
    const both = parseGcode(`G21 G90\n${plane}\nG0 X0 Y0 Z0\nG2 X10 Y10 Z10 ${off} R10 F100\nM30`);
    assert.equal(both.arcErrors[0]?.reason, 'conflicting-params', `expected conflicting-params in ${plane} with ${off}`);
  }

  const zeroChordR = parseGcode('G21 G90\nG0 X0 Y0\nG2 X0 Y0 R10 F100\nM30');
  assert.equal(zeroChordR.arcErrors[0]?.reason, 'zero-chord-r');

  const zeroIjk = parseGcode('G21 G90\nG0 X0 Y0\nG2 X0 Y0 I0 J0 F100\nM30');
  assert.equal(zeroIjk.arcErrors[0]?.reason, 'zero-radius');
});

test('property: safety validator catches spoilboard gouge, spindle-off cut, rapid hazards, plunge limits, and non-finite options', () => {
  const rand = mulberry32(606);

  const infOpts = validateGcode('G21 G90\nM3 S16000\nG0 Z5\nG1 Z-100 F300\nM5\nT2 M6\nM30', {
    machineId: 'avid-pro6096',
    thicknessMm: Infinity,
    spoilboardAllowanceMm: Infinity,
    safeZMm: Infinity,
  });
  assert.ok(issueIds(infOpts).has('spoilboard-gouge'));
  assert.ok(issueIds(infOpts).has('invalid-setup'));
  const tcWarn = infOpts.issues.find((i) => i.id === 'unsafe-tool-change');
  assert.ok(tcWarn && !tcWarn.message.includes('Infinity'), `expected finite safe clearance in tool change warning, got: ${tcWarn?.message}`);

  const sumOverflow = validateGcode('G21 G90\nM3 S16000\nG0 Z5\nG1 Z-100 F300\nM5\nM30', {
    machineId: 'avid-pro6096',
    thicknessMm: 1e308,
    spoilboardAllowanceMm: 1e308,
    safeZMm: 1e308,
  });
  assert.ok(issueIds(sumOverflow).has('spoilboard-gouge'));
  assert.ok(issueIds(sumOverflow).has('invalid-setup'));

  for (const protoKey of ['constructor', '__proto__', 'toString', 'valueOf']) {
    const res = validateGcode('G21 G90\nM3 S35000\nG0 Z5\nG1 Z-100 F5000\nG1 X99999 F5000\nM5\nM30', {
      machineId: protoKey,
    });
    assert.equal(res.summary.passed, false, `prototype machineId "${protoKey}" bypassed checks`);
    assert.ok(issueIds(res).has('spoilboard-gouge'));
    assert.ok(issueIds(res).has('travel-exceeded'));

    const varRes = validateGcode('G21 G90\nM3 S16000\nG0 Z5\nG1 X99999 F500\nM5\nM30', {
      machineId: 'xcarve',
      machineOverrides: { variant: protoKey },
    });
    assert.equal(varRes.summary.passed, false, `prototype variant "${protoKey}" bypassed travel-exceeded`);
    assert.ok(issueIds(varRes).has('travel-exceeded'));
  }

  const nullOpts = validateGcode('G21 G90\nM3 S16000\nG0 Z5\nG1 Z-100 F300\nM5\nM30', null);
  assert.ok(issueIds(nullOpts).has('spoilboard-gouge'));

  for (let i = 0; i < 60; i++) {
    const zZero = i % 2 === 0 ? 'top' : 'spoilboard';
    const thickness = 10 + rand() * 30;
    const allow = 0.2 + rand() * 1.0;
    const stockTop = zZero === 'spoilboard' ? thickness : 0;
    const stockBottom = zZero === 'spoilboard' ? 0 : -thickness;
    const safeZ = stockTop + 8;

    const gougeZ = stockBottom - allow - (0.5 + rand() * 5);
    const gougeRes = validateGcode(
      `G21 G90\nM3 S16000\nG0 Z${safeZ.toFixed(2)}\nG1 Z${gougeZ.toFixed(2)} F300\nG0 Z${safeZ.toFixed(2)}\nM5\nM30`,
      { machineId: 'avid-pro6096', zZero, thicknessMm: thickness, spoilboardAllowanceMm: allow },
    );
    assert.ok(issueIds(gougeRes).has('spoilboard-gouge'), `missed spoilboard-gouge (zZero=${zZero}, Z=${gougeZ})`);

    const cutZ = stockTop - (1 + rand() * (thickness * 0.5));
    const noSpindle = validateGcode(
      `G21 G90\nG0 Z${safeZ.toFixed(2)}\nG1 Z${cutZ.toFixed(2)} F300\nG0 Z${safeZ.toFixed(2)}\nM5\nM30`,
      { machineId: 'avid-pro6096', zZero, thicknessMm: thickness, spoilboardAllowanceMm: allow },
    );
    assert.ok(issueIds(noSpindle).has('cut-spindle-off'));

    const rapidRes = validateGcode(
      `G21 G90\nM3 S16000\nG0 Z${safeZ.toFixed(2)}\nG0 Z${cutZ.toFixed(2)}\nG0 X20\nG0 Z${safeZ.toFixed(2)}\nM5\nM30`,
      { machineId: 'avid-pro6096', zZero, thicknessMm: thickness, spoilboardAllowanceMm: allow },
    );
    assert.ok(issueIds(rapidRes).has('rapid-plunge'));
    assert.ok(issueIds(rapidRes).has('rapid-into-stock'));

    const cleanRes = validateGcode(
      `G21 G90\nM3 S16000\nG0 Z${safeZ.toFixed(2)}\nG1 Z${cutZ.toFixed(2)} F300\nG1 X40 Y20 F1200\nG0 Z${safeZ.toFixed(2)}\nM5\nM30`,
      { machineId: 'avid-pro6096', zZero, thicknessMm: thickness, spoilboardAllowanceMm: allow },
    );
    assert.equal(cleanRes.summary.errors, 0, JSON.stringify(cleanRes.issues));
    assert.equal(cleanRes.summary.warnings, 0, JSON.stringify(cleanRes.issues));
  }
});

test('property: dogbone reliefs reach corner along uSolid and never invert across 200 random corners', () => {
  const rand = mulberry32(707);

  for (let i = 0; i < 200; i++) {
    const orientation = i % 2 === 0 ? 1 : -1;
    const baseAngle = rand() * Math.PI * 2;
    const turnAngle = (0.65 + rand() * 1.35) * (orientation > 0 ? -1 : 1);
    const lenIn = 0.08 + rand() * 4;
    const lenOut = 0.08 + rand() * 4;
    const curr = [(rand() - 0.5) * 100, (rand() - 0.5) * 100];
    const prev = [curr[0] - Math.cos(baseAngle) * lenIn, curr[1] - Math.sin(baseAngle) * lenIn];
    const next = [curr[0] + Math.cos(baseAngle + turnAngle) * lenOut, curr[1] + Math.sin(baseAngle + turnAngle) * lenOut];
    const bitD = 0.0625 + rand() * 0.75;

    const relief = computeDogboneCorner(prev, curr, next, bitD, orientation);
    assert.ok(relief, `expected concave relief on trial ${i}`);
    assert.ok(relief.arcPoints.length >= 2);

    const first = relief.arcPoints[0];
    const last = relief.arcPoints[relief.arcPoints.length - 1];
    assert.ok(Math.hypot(first[0] - relief.entry[0], first[1] - relief.entry[1]) < 1e-6);
    assert.ok(Math.hypot(last[0] - relief.exit[0], last[1] - relief.exit[1]) < 1e-6);

    const entryProj = (relief.entry[0] - curr[0]) * relief.uSolid[0] + (relief.entry[1] - curr[1]) * relief.uSolid[1];
    const projs = relief.arcPoints.map(([px, py]) => {
      assert.ok(Number.isFinite(px) && Number.isFinite(py));
      return (px - curr[0]) * relief.uSolid[0] + (py - curr[1]) * relief.uSolid[1];
    });
    assert.ok(Math.max(...projs) >= -1e-6, `trial ${i} did not reach corner along uSolid`);
    assert.ok(Math.min(...projs) >= entryProj - 1e-6, `trial ${i} inverted into air side`);
  }

  const rectCCW = [[0, 0], [10, 0], [10, 6], [0, 6]];
  const rectCW = [...rectCCW].reverse();
  assert.equal(applyDogbones(rectCCW, 0.25).reliefs.length, 0);
  assert.equal(applyDogbones(rectCW, 0.25).reliefs.length, 0);
});

test('property: all 5 parametric templates produce non-overlapping finite DXF/SVG or fail closed across 150 seeded inputs', () => {
  const rand = mulberry32(808);
  const hostilePool = [0, -5, 1e-6, 1e6, 1e308, Infinity, -Infinity, NaN];

  const tray = TEMPLATES.find((t) => t.id === 'router-bit-tray');
  assert.throws(
    () => tray.generate({ halfCount: 4, quarterCount: 0, eighthCount: 0, er20Count: 0, clearance: 1.0, margin: 0.75 }, 'inch'),
    /overlaps adjacent holes/,
  );
  const singleHoleTray = tray.generate({ halfCount: 1, quarterCount: 0, eighthCount: 0, er20Count: 0, clearance: 1.0, margin: 0.75 }, 'inch');
  assert.equal(singleHoleTray.entities.filter((e) => e.type === 'circle').length, 1);

  const clamps = TEMPLATES.find((t) => t.id === 'avid-holddown-clamps');
  assert.throws(
    () => clamps.generate({ clampLength: 1e308, clampWidth: 1.5, slotWidth: 0.34, camRadius: 1e308, quantity: 4 }, 'inch'),
    /overflowed finite bounds/,
  );
  const divider = TEMPLATES.find((t) => t.id === 'cross-lap-divider');
  assert.throws(
    () => divider.generate({ panelWidth: 18, panelHeight: 1e308, slotCount: 2, thickness: 0.75, clearance: 0.015, bitDiameter: 0.25 }, 'inch'),
    /overflowed finite bounds/,
  );

  const box = TEMPLATES.find((t) => t.id === 'dogbone-finger-box');
  assert.throws(
    () => TEMPLATES.find((t) => t.id === 'bench-dog-grid').generate({ boardWidth: 1.7e308, boardHeight: 1.7e308, holeDiameter: 1.5e308, pitch: 4, margin: 0.8e308 }, 'inch'),
    /spacing overflowed finite bounds/,
  );
  assert.throws(
    () => box.generate({ boxWidth: 1e308, boxDepth: 6, boxHeight: 4, thickness: 0.5, fingerWidth: 1e308, clearance: 0.01, bitDiameter: 0.25, includeLid: 1 }, 'inch'),
    /overflowed finite bounds/,
  );
  assert.throws(
    () => box.generate({ boxWidth: 10, boxDepth: 6, boxHeight: 4, thickness: 0.5, fingerWidth: 1, clearance: 1.5, bitDiameter: 0.25, includeLid: 1 }, 'inch'),
    /prevent self-intersecting joints/,
  );
  assert.throws(
    () => box.generate({ boxWidth: 10, boxDepth: 6, boxHeight: 2, thickness: 1.2, fingerWidth: 1.5, clearance: 0.01, bitDiameter: 0.25, includeLid: 1 }, 'inch'),
    /too little wall between opposite finger slots/,
  );
  assert.throws(
    () => box.generate({ boxWidth: 10, boxDepth: 6, boxHeight: 2, thickness: 0.9, fingerWidth: 1.3, clearance: 0.01, bitDiameter: 0.25, includeLid: 1 }, 'inch'),
    /too little wall between opposite finger slots/,
  );

  for (const tpl of TEMPLATES) {
    for (let i = 0; i < 30; i++) {
      const units = i % 2 === 0 ? 'inch' : 'mm';
      const vals = {};
      const adversarial = i >= 18;
      for (const p of tpl.params) {
        if (adversarial && rand() < 0.35) {
          vals[p.key] = hostilePool[Math.floor(rand() * hostilePool.length)];
        } else {
          const base = units === 'inch' ? p.defaultIn : p.defaultMm;
          vals[p.key] = p.integer
            ? Math.max(p.min ?? 0, Math.min(p.max ?? 12, Math.round(base * (0.5 + rand()))))
            : base * (0.6 + rand() * 0.9);
        }
      }

      let drawing;
      try {
        drawing = tpl.generate(vals, units);
      } catch {
        continue;
      }

      assert.ok(Number.isFinite(drawing.width) && drawing.width > 0);
      assert.ok(Number.isFinite(drawing.height) && drawing.height > 0);

      const circles = drawing.entities.filter((e) => e.type === 'circle');
      for (let a = 0; a < circles.length; a++) {
        assert.ok(circles[a].r > 0 && Number.isFinite(circles[a].r));
        if (tpl.id === 'bench-dog-grid') {
          assert.ok(circles[a].cx - circles[a].r >= -1e-6 && circles[a].cx + circles[a].r <= drawing.width + 1e-6);
          assert.ok(circles[a].cy - circles[a].r >= -1e-6 && circles[a].cy + circles[a].r <= drawing.height + 1e-6);
        }
        for (let b = a + 1; b < circles.length; b++) {
          const dist = Math.hypot(circles[a].cx - circles[b].cx, circles[a].cy - circles[b].cy);
          assert.ok(dist >= circles[a].r + circles[b].r - 1e-5, `${tpl.id} produced overlapping circles`);
        }
      }

      const dxf = toDxfR12(drawing);
      const svg = toSvg(drawing);
      assertValidDxfStructure(dxf);
      assertValidSvgStructure(svg);
    }
  }
});

test('property: DXF/SVG exporters escape hostile titles, reject invalid layers, and reject non-positive circle radii', () => {
  for (const badR of [0, -5, 0.0004, Number.NaN, Infinity]) {
    const drawing = { title: 'BadCircle', units: 'mm', entities: [{ type: 'circle', layer: 'DRILL', cx: 10, cy: 10, r: badR }] };
    assert.throws(() => toDxfR12(drawing));
    assert.throws(() => toSvg(drawing));
  }
  const inchCircle = (r) => ({ title: 'SubQuantumIn', units: 'inch', entities: [{ type: 'circle', layer: 'DRILL', cx: 1, cy: 1, r }] });
  assert.throws(() => toSvg(inchCircle(0.00004)), /positive at export precision/);
  assert.throws(() => toDxfR12(inchCircle(0.00004)), /positive at export precision/);
  assert.match(toSvg(inchCircle(0.0004)), /r="0\.0004"/);
  assert.match(toDxfR12(inchCircle(0.0004)), /\r\n0\.0004\r\n/);

  for (const protoLayer of ['constructor', '__proto__', 'toString', 'valueOf', 'hasOwnProperty']) {
    const drawing = { title: 'ProtoLayer', units: 'mm', entities: [{ type: 'circle', layer: protoLayer, cx: 10, cy: 10, r: 5 }] };
    const dxf = toDxfR12(drawing);
    const svg = toSvg(drawing);
    assertValidDxfStructure(dxf);
    assertValidSvgStructure(svg);
    assert.ok(!dxf.includes('undefined'), `DXF leaked undefined for layer ${protoLayer}`);
    assert.ok(!svg.includes('undefined'), `SVG leaked undefined for layer ${protoLayer}`);
  }

  const hostileTitles = [
    '" onload="alert(1)" data-x="',
    '<script>alert(1)</script>',
    "A & B ' < > \" ]]>",
  ];
  for (const title of hostileTitles) {
    const drawing = {
      title,
      units: 'mm',
      entities: [{ type: 'circle', layer: 'DRILL', cx: 5, cy: 5, r: 2 }],
    };
    const svg = toSvg(drawing);
    assertValidSvgStructure(svg);
    assert.ok(!svg.includes('<script>'));
    assert.ok(!svg.includes('" onload='));
  }

  const badLayers = [
    'DRILL\r\n0\r\nEOF',
    'CUT" onclick="x',
    'LAYER WITH SPACES',
    '../etc/passwd',
    'A'.repeat(32),
  ];
  for (const layer of badLayers) {
    const drawing = { title: 'Test', units: 'mm', entities: [{ type: 'circle', layer, cx: 5, cy: 5, r: 2 }] };
    assert.throws(() => toDxfR12(drawing), /Invalid DXF\/SVG layer name/);
    assert.throws(() => toSvg(drawing), /Invalid DXF\/SVG layer name/);
  }
});

test('property: all 3 LoftLine gadgets enforce finiteness, non-overlapping holes, and safe geometry across hostile & valid params', () => {
  const runGadget = (file, overrides, units = 'inch', material = {}, depths = []) => {
    const source = fs.readFileSync(path.join(GADGET_DIR, file), 'utf8');
    const factor = units === 'mm' ? 25.4 : 1;
    const shapes = [];
    const loftline = {
      units,
      inch: factor,
      mm: units === 'inch' ? 1 / 25.4 : 1,
      material: { width: 48 * factor, height: 48 * factor, thickness: 0.75 * factor, zZero: 'top', safeZ: 0.25 * factor, ...material },
      params: {
        boardWidth: 24 * factor, boardHeight: 24 * factor, holeDiameter: 0.75 * factor, pitch: 4 * factor, margin: 2 * factor,
        halfCount: 6, quarterCount: 8, eighthCount: 8, er20Count: 4, clearance: 0.02 * factor,
        boxWidth: 10 * factor, boxDepth: 6 * factor, boxHeight: 4 * factor, thickness: 0.5 * factor,
        fingerWidth: 1 * factor, bitDiameter: 0.25 * factor, includeLid: true,
        addToolpaths: true, toolpathMode: 'pocket',
        ...overrides,
      },
      layer: () => 'l0',
      rectangle: (x, y, w, h) => {
        assert.ok(Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0);
        shapes.push({ kind: 'rect', x, y, w, h });
        return `s${shapes.length}`;
      },
      circle: (cx, cy, r) => {
        assert.ok(Number.isFinite(cx) && Number.isFinite(cy) && Number.isFinite(r) && r > 0);
        shapes.push({ kind: 'circle', cx, cy, r });
        return `s${shapes.length}`;
      },
      addShape: (paths) => {
        shapes.push({ kind: 'shape', paths });
        return `s${shapes.length}`;
      },
      path: () => {
        const pts = [];
        return {
          pts,
          moveTo(x, y) { assert.ok(Number.isFinite(x) && Number.isFinite(y)); pts.push([x, y]); return this; },
          lineTo(x, y) { assert.ok(Number.isFinite(x) && Number.isFinite(y)); pts.push([x, y]); return this; },
          close() { return this; },
        };
      },
      addToolpath: (kind, ids, toolpath) => {
        depths.push(toolpath.depth);
        return 't0';
      },
      message: () => {},
    };
    const sandbox = vm.createContext({ loftline, console: { log() {}, warn() {}, error() {} } });
    vm.runInContext(source, sandbox, { timeout: 2000 });
    return shapes;
  };

  assert.throws(() => runGadget('hackrva-bench-dog-grid.js', { holeDiameter: 6, pitch: 2, margin: 3.5 }), /do not overlap/);
  const fallbackGrid = runGadget('hackrva-bench-dog-grid.js', { holeDiameter: 6, pitch: 0, margin: 3.5, boardWidth: 24, boardHeight: 24 });
  const fallbackCircles = fallbackGrid.filter((s) => s.kind === 'circle');
  assert.ok(fallbackCircles.length >= 1);
  for (let a = 0; a < fallbackCircles.length; a++) {
    for (let b = a + 1; b < fallbackCircles.length; b++) {
      assert.ok(
        Math.hypot(fallbackCircles[a].cx - fallbackCircles[b].cx, fallbackCircles[a].cy - fallbackCircles[b].cy) >=
          fallbackCircles[a].r + fallbackCircles[b].r - 1e-6,
      );
    }
  }
  assert.throws(() => runGadget('hackrva-bench-dog-grid.js', { boardWidth: Infinity, pitch: Infinity }), /finite number/);
  assert.throws(
    () => runGadget('hackrva-bench-dog-grid.js', { boardWidth: 1.7e308, boardHeight: 1.7e308, holeDiameter: 1.5e308, pitch: 0, margin: 0.8e308 }),
    /spacing overflowed finite bounds/,
  );
  assert.throws(
    () => runGadget('hackrva-bench-dog-grid.js', { boardWidth: 1.7e308, boardHeight: 1.7e308, holeDiameter: 1.5e308, pitch: 4, margin: 0.8e308 }),
    /do not overlap/,
  );
  for (const file of ['hackrva-bench-dog-grid.js', 'hackrva-router-bit-tray.js']) {
    for (const badThickness of [Infinity, -Infinity, Number.NaN, '0.75']) {
      assert.throws(() => runGadget(file, {}, 'inch', { thickness: badThickness }), /Material thickness must be a finite number/);
    }
    const depths = [];
    runGadget(file, {}, 'inch', { thickness: undefined }, depths);
    assert.ok(depths.length > 0 && depths.every((d) => Number.isFinite(d) && d > 0), `${file} forwarded a non-finite toolpath depth`);
  }
  assert.throws(() => runGadget('hackrva-router-bit-tray.js', { halfCount: 4, clearance: 1.0 }), /holes overlap/);
  const singleHoleGadget = runGadget('hackrva-router-bit-tray.js', { halfCount: 1, quarterCount: 0, eighthCount: 0, er20Count: 0, clearance: 1.0 });
  assert.equal(singleHoleGadget.filter((s) => s.kind === 'circle').length, 1);
  assert.throws(() => runGadget('hackrva-router-bit-tray.js', { margin: Infinity }), /finite number/);
  assert.throws(() => runGadget('hackrva-router-bit-tray.js', { halfCount: Number.NaN }), /finite number/);
  assert.throws(() => runGadget('hackrva-dogbone-box.js', { clearance: 1.5 }), /self-intersecting/);
  assert.throws(() => runGadget('hackrva-dogbone-box.js', { boxHeight: 2, thickness: 1.2 }), /too little wall between opposite slots/);
  assert.throws(() => runGadget('hackrva-dogbone-box.js', { boxHeight: 2, thickness: 0.9, fingerWidth: 1.3, bitDiameter: 0.25 }), /too little wall between opposite slots/);
  assert.throws(() => runGadget('hackrva-dogbone-box.js', { boxWidth: Infinity, fingerWidth: Infinity }), /finite number/);

  const rand = mulberry32(909);
  for (let i = 0; i < 15; i++) {
    const units = i % 2 === 0 ? 'inch' : 'mm';
    const f = units === 'mm' ? 25.4 : 1;
    const gridShapes = runGadget('hackrva-bench-dog-grid.js', {
      boardWidth: (12 + rand() * 24) * f,
      boardHeight: (12 + rand() * 24) * f,
      holeDiameter: (0.5 + rand() * 0.5) * f,
      pitch: (3 + rand() * 3) * f,
      margin: (1.5 + rand() * 2) * f,
    }, units);
    const circles = gridShapes.filter((s) => s.kind === 'circle');
    assert.ok(circles.length >= 1);
    for (let a = 0; a < circles.length; a++) {
      for (let b = a + 1; b < circles.length; b++) {
        assert.ok(Math.hypot(circles[a].cx - circles[b].cx, circles[a].cy - circles[b].cy) >= circles[a].r + circles[b].r - 1e-6);
      }
    }

    const boxShapes = runGadget('hackrva-dogbone-box.js', {
      boxWidth: (6 + rand() * 8) * f,
      boxDepth: (4 + rand() * 6) * f,
      boxHeight: (3 + rand() * 5) * f,
      thickness: (0.25 + rand() * 0.5) * f,
      fingerWidth: (0.8 + rand() * 0.8) * f,
      clearance: (0.005 + rand() * 0.02) * f,
      bitDiameter: (0.125 + rand() * 0.25) * f,
      includeLid: i % 2 === 0,
    }, units);
    assert.equal(boxShapes.length, i % 2 === 0 ? 6 : 5);
  }
});

test('property: DOM el() blocks case-insensitive on* string attributes across event names', () => {
  const attrs = new Map();
  const listeners = [];
  const prevDoc = globalThis.document;
  globalThis.document = {
    createElement: () => ({
      setAttribute(k, v) { attrs.set(k, v); },
      addEventListener(type, fn) { listeners.push([type, fn]); },
      appendChild() {},
    }),
    createTextNode: (t) => t,
  };
  try {
    const fn = () => {};
    el('button', {
      onclick: 'alert(1)',
      ONCLICK: 'alert(2)',
      OnMouseOver: 'alert(3)',
      oNfOcUs: 'alert(4)',
      onError: 'alert(5)',
      onClick: fn,
      'data-safe': 'ok',
    });
    assert.equal(attrs.size, 1);
    assert.equal(attrs.get('data-safe'), 'ok');
    assert.equal(listeners.length, 1);
    assert.equal(listeners[0][0], 'click');
    assert.equal(listeners[0][1], fn);
  } finally {
    globalThis.document = prevDoc;
  }
});
