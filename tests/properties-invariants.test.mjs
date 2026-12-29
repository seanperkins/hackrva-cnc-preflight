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
  // Every circle radius must be strictly positive
  for (const m of svg.matchAll(/<circle[^>]*\sr="([^"]+)"/g)) {
    const r = Number(m[1]);
    assert.ok(Number.isFinite(r) && r > 0, `SVG circle radius must be positive, got ${m[1]}`);
  }
}

// ============================================================================
// Cluster 1: G-code Lexer & Parser Invariants
// ============================================================================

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
    // Semicolon inside parenthetical comment must NOT hide trailing hazardous G-code
    const res = validateGcode(`G21 G90\nG0 Z5\n(${note}) G0 Z${z}\nM5\nM30`, { machineId: 'avid-pro6096' });
    assert.equal(res.parsed.moves.length, 2);
    assert.ok(issueIds(res).has('rapid-plunge'), `semicolon inside parens hid rapid plunge on trial ${i}`);
  }

  // Unmatched closing ')' outside comment must fail closed (BUG-2 regression + property)
  for (const line of [')', 'G0 Z5 )', 'G1 X10) F100', '(ok)) G0 Z5']) {
    const stripped = stripCommentsWithErrors(line);
    assert.equal(stripped.error?.reason, 'unmatched-paren', `expected unmatched-paren for "${line}"`);
  }
  const strayRes = validateGcode('G21 G90\nM3 S16000\nG0 Z5 )\nG1 X10 F500\nM5\nM30', { machineId: 'avid-pro6096' });
  assert.equal(strayRes.summary.passed, false);
  assert.ok(issueIds(strayRes).has('parse-error'));

  // Nested and unclosed parens fail closed while still parsing trailing G-code after first ')'
  const nested = stripCommentsWithErrors('((outer) G0 Z-40 )');
  assert.equal(nested.error?.reason, 'nested-paren');
  assert.equal(nested.text, 'G0 Z-40');

  const unclosed = stripCommentsWithErrors('G0 Z5 (missing close');
  assert.equal(unclosed.error?.reason, 'unclosed-paren');
  assert.equal(unclosed.text, 'G0 Z5');
});

test('property: intra-block word order invariance for units, spindle S/M3/M5, and tool changes', () => {
  // S0 M5 and M5 S0 must both pass cleanly (BUG-3 regression)
  const s0m5 = validateGcode('G21 G90\nS16000 M3\nG0 Z5\nG1 Z-1 F300\nG0 Z5\nS0 M5\nM30', { machineId: 'avid-pro6096' });
  const m5s0 = validateGcode('G21 G90\nS16000 M3\nG0 Z5\nG1 Z-1 F300\nG0 Z5\nM5 S0\nM30', { machineId: 'avid-pro6096' });
  assert.equal(s0m5.summary.passed, true);
  assert.equal(m5s0.summary.passed, true);
  assert.equal(s0m5.issues.length, 0);
  assert.equal(m5s0.issues.length, 0);

  // S0 M3 and M3 S0 must both fail with rpm-out-of-range error
  for (const block of ['S0 M3', 'M3 S0', 'S-100 M3', 'M3 S-100']) {
    const res = validateGcode(`G21 G90\nS16000\n${block}\nG0 Z5\nG1 X10 F300\nM5\nM30`, { machineId: 'avid-pro6096' });
    assert.equal(res.summary.passed, false, `expected failure for ${block}`);
    assert.equal(res.issues.find((i) => i.id === 'rpm-out-of-range')?.severity, 'error');
  }

  // S0 alone while spindle is running still errors
  const midZero = validateGcode('G21 G90\nS16000 M3\nG0 Z5\nS0\nG1 X10 F300\nM5\nM30', { machineId: 'avid-pro6096' });
  assert.equal(midZero.summary.passed, false);
  assert.equal(midZero.issues.find((i) => i.id === 'rpm-out-of-range')?.severity, 'error');

  // Permutations of G20/G21 + X + Y + F on a single block produce identical coordinates & feed
  const rand = mulberry32(303);
  for (let i = 0; i < 40; i++) {
    const unitCode = i % 2 === 0 ? 'G21' : 'G20';
    const x = (1 + rand() * 10).toFixed(3);
    const y = (1 + rand() * 10).toFixed(3);
    const f = (20 + rand() * 80).toFixed(1);
    const words = [unitCode, 'G1', `X${x}`, `Y${y}`, `F${f}`];
    // Fisher-Yates shuffle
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
  // BUG-1 & BUG-13: huge numeric overflow (including non-axis words S/T) and scientific notation
  const huge = '9'.repeat(320);
  const overflowCases = [
    `G21 G90\nM3 S16000\nG0 Z5\nG1 X-${huge} F100\nM5\nM30`,
    `G21 G90\nM3 S16000\nG0 Z5\nG1 Z-${huge} F3000\nM5\nM30`,
    `G21 G91\nM3 S16000\nG0 X${'9'.repeat(308)}\nG1 X${'9'.repeat(308)} F100\nM5\nM30`,
    `G20 G90\nM3 S16000\nG0 Z1\nG1 X1 F${'9'.repeat(308)}\nM5\nM30`,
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

  // BUG-13: finite and huge scientific notation must both fail closed as scientific-notation
  for (const sciLine of ['G1 X1e-3 F100', 'G1 X1e2 F100', 'G1 X1e308 F100']) {
    const res = validateGcode(`G20 G90\nM3 S16000\nG0 Z1\n${sciLine}\nM5\nM30`, { machineId: 'avid-pro6096' });
    assert.equal(res.summary.passed, false, `expected scientific-notation failure for ${sciLine}`);
    assert.ok(
      res.parsed.parseErrors.some((e) => e.reason === 'scientific-notation'),
      `expected scientific-notation parseError for ${sciLine}`,
    );
  }

  // Macros, unmodeled canned cycles (even after active G0/G1), and O-code subroutines must fail closed with exact reasons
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

  // BUG-4: axis words before any motion mode must fail closed
  const noMode = validateGcode('G21 G90\nM3 S16000\nX100 Y100 Z-50 F1000\nG0 Z5\nM5\nM30', { machineId: 'avid-pro6096' });
  assert.equal(noMode.summary.passed, false);
  assert.equal(noMode.parsed.parseErrors[0]?.reason, 'missing-motion-mode');

  // BUG-5: duplicate words (X/Y/Z/I/J/K/R/F/S) and conflicting modal groups fail closed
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

// ============================================================================
// Cluster 2: 3D Motion, Analytic Arc Extrema & Plunge Safety Invariants
// ============================================================================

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

    // Dense 2000-step numerical oracle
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
  // BUG-6 regressions
  const shortR0 = parseGcode('G21 G90\nG0 X0 Y0\nG2 X0.02 Y0 R0 F100\nM30');
  assert.equal(shortR0.arcErrors[0]?.reason, 'zero-radius');

  for (const [plane, off] of [['G17', 'I5 J0'], ['G18', 'I5 K0'], ['G19', 'J5 K0']]) {
    const both = parseGcode(`G21 G90\n${plane}\nG0 X0 Y0 Z0\nG2 X10 Y10 Z10 ${off} R10 F100\nM30`);
    assert.equal(both.arcErrors[0]?.reason, 'conflicting-params', `expected conflicting-params in ${plane}`);
  }

  const zeroChordR = parseGcode('G21 G90\nG0 X0 Y0\nG2 X0 Y0 R10 F100\nM30');
  assert.equal(zeroChordR.arcErrors[0]?.reason, 'zero-chord-r');

  const zeroIjk = parseGcode('G21 G90\nG0 X0 Y0\nG2 X0 Y0 I0 J0 F100\nM30');
  assert.equal(zeroIjk.arcErrors[0]?.reason, 'zero-radius');
});

test('property: safety validator catches spoilboard gouge, spindle-off cut, rapid hazards, plunge limits, and non-finite options', () => {
  const rand = mulberry32(606);

  // BUG-7 regression: non-finite thicknessMm/spoilboardAllowanceMm/safeZMm must NOT disable safety checks
  const infOpts = validateGcode('G21 G90\nM3 S16000\nG0 Z5\nG1 Z-100 F300\nM5\nM30', {
    machineId: 'avid-pro6096',
    thicknessMm: Infinity,
    spoilboardAllowanceMm: Infinity,
    safeZMm: Infinity,
  });
  assert.ok(issueIds(infOpts).has('spoilboard-gouge'));

  for (let i = 0; i < 60; i++) {
    const zZero = i % 2 === 0 ? 'top' : 'spoilboard';
    const thickness = 10 + rand() * 30;
    const allow = 0.2 + rand() * 1.0;
    const stockTop = zZero === 'spoilboard' ? thickness : 0;
    const stockBottom = zZero === 'spoilboard' ? 0 : -thickness;
    const safeZ = stockTop + 8;

    // 1. Cut deeper than limit must ALWAYS trigger spoilboard-gouge
    const gougeZ = stockBottom - allow - (0.5 + rand() * 5);
    const gougeRes = validateGcode(
      `G21 G90\nM3 S16000\nG0 Z${safeZ.toFixed(2)}\nG1 Z${gougeZ.toFixed(2)} F300\nG0 Z${safeZ.toFixed(2)}\nM5\nM30`,
      { machineId: 'avid-pro6096', zZero, thicknessMm: thickness, spoilboardAllowanceMm: allow },
    );
    assert.ok(issueIds(gougeRes).has('spoilboard-gouge'), `missed spoilboard-gouge (zZero=${zZero}, Z=${gougeZ})`);

    // 2. Cut inside stock with spindle OFF must ALWAYS trigger cut-spindle-off
    const cutZ = stockTop - (1 + rand() * (thickness * 0.5));
    const noSpindle = validateGcode(
      `G21 G90\nG0 Z${safeZ.toFixed(2)}\nG1 Z${cutZ.toFixed(2)} F300\nG0 Z${safeZ.toFixed(2)}\nM5\nM30`,
      { machineId: 'avid-pro6096', zZero, thicknessMm: thickness, spoilboardAllowanceMm: allow },
    );
    assert.ok(issueIds(noSpindle).has('cut-spindle-off'));

    // 3. Rapid XY inside stock must ALWAYS trigger rapid-into-stock; rapid down into stock triggers rapid-plunge
    const rapidRes = validateGcode(
      `G21 G90\nM3 S16000\nG0 Z${safeZ.toFixed(2)}\nG0 Z${cutZ.toFixed(2)}\nG0 X20\nG0 Z${safeZ.toFixed(2)}\nM5\nM30`,
      { machineId: 'avid-pro6096', zZero, thicknessMm: thickness, spoilboardAllowanceMm: allow },
    );
    assert.ok(issueIds(rapidRes).has('rapid-plunge'));
    assert.ok(issueIds(rapidRes).has('rapid-into-stock'));

    // 4. Clean cut strictly inside stock at safe plunge/RPM/travel must ALWAYS pass with 0 errors and 0 warnings
    const cleanRes = validateGcode(
      `G21 G90\nM3 S16000\nG0 Z${safeZ.toFixed(2)}\nG1 Z${cutZ.toFixed(2)} F300\nG1 X40 Y20 F1200\nG0 Z${safeZ.toFixed(2)}\nM5\nM30`,
      { machineId: 'avid-pro6096', zZero, thicknessMm: thickness, spoilboardAllowanceMm: allow },
    );
    assert.equal(cleanRes.summary.errors, 0, JSON.stringify(cleanRes.issues));
    assert.equal(cleanRes.summary.warnings, 0, JSON.stringify(cleanRes.issues));
  }
});

// ============================================================================
// Cluster 3: Parametric DXF/SVG, Dogbone & LoftLine Gadget Invariants
// ============================================================================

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

    // Start/end match entry/exit
    const first = relief.arcPoints[0];
    const last = relief.arcPoints[relief.arcPoints.length - 1];
    assert.ok(Math.hypot(first[0] - relief.entry[0], first[1] - relief.entry[1]) < 1e-6);
    assert.ok(Math.hypot(last[0] - relief.exit[0], last[1] - relief.exit[1]) < 1e-6);

    // Every point finite; reaches corner (proj >= 0); never swings behind entry/exit on air side
    const entryProj = (relief.entry[0] - curr[0]) * relief.uSolid[0] + (relief.entry[1] - curr[1]) * relief.uSolid[1];
    const projs = relief.arcPoints.map(([px, py]) => {
      assert.ok(Number.isFinite(px) && Number.isFinite(py));
      return (px - curr[0]) * relief.uSolid[0] + (py - curr[1]) * relief.uSolid[1];
    });
    assert.ok(Math.max(...projs) >= -1e-6, `trial ${i} did not reach corner along uSolid`);
    assert.ok(Math.min(...projs) >= entryProj - 1e-6, `trial ${i} inverted into air side`);
  }

  // Convex polygons (both CCW and CW) must produce ZERO reliefs
  const rectCCW = [[0, 0], [10, 0], [10, 6], [0, 6]];
  const rectCW = [...rectCCW].reverse();
  assert.equal(applyDogbones(rectCCW, 0.25).reliefs.length, 0);
  assert.equal(applyDogbones(rectCW, 0.25).reliefs.length, 0);
});

test('property: all 5 parametric templates produce non-overlapping finite DXF/SVG or fail closed across 150 seeded inputs', () => {
  const rand = mulberry32(808);
  const hostilePool = [0, -5, 1e-6, 1e6, 1e308, Infinity, -Infinity, NaN];

  // Explicit regressions for BUG-8, BUG-9, BUG-10
  const tray = TEMPLATES.find((t) => t.id === 'router-bit-tray');
  assert.throws(
    () => tray.generate({ halfCount: 4, quarterCount: 0, eighthCount: 0, er20Count: 0, clearance: 1.0, margin: 0.75 }, 'inch'),
    /overlaps adjacent holes/,
  );

  const box = TEMPLATES.find((t) => t.id === 'dogbone-finger-box');
  assert.throws(
    () => box.generate({ boxWidth: 10, boxDepth: 6, boxHeight: 4, thickness: 0.5, fingerWidth: 1, clearance: 1.5, bitDiameter: 0.25, includeLid: 1 }, 'inch'),
    /prevent self-intersecting joints/,
  );
  assert.throws(
    () => box.generate({ boxWidth: 10, boxDepth: 6, boxHeight: 2, thickness: 1.2, fingerWidth: 1.5, clearance: 0.01, bitDiameter: 0.25, includeLid: 1 }, 'inch'),
    /too thick for box dimensions/,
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
        continue; // cleanly rejected out-of-range/overlapping/overflowing input
      }

      assert.ok(Number.isFinite(drawing.width) && drawing.width > 0);
      assert.ok(Number.isFinite(drawing.height) && drawing.height > 0);

      // Circles on the same drawing must never overlap and must stay inside board for bench-dog-grid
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
  // BUG-11 regression: toSvg must reject r <= 0 just like toDxfR12
  for (const badR of [0, -5, Number.NaN, Infinity]) {
    const drawing = { title: 'BadCircle', units: 'mm', entities: [{ type: 'circle', layer: 'DRILL', cx: 10, cy: 10, r: badR }] };
    assert.throws(() => toDxfR12(drawing));
    assert.throws(() => toSvg(drawing));
  }

  // Hostile XSS / XML / DXF-injection payloads in titles and layer names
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
  const runGadget = (file, overrides, units = 'inch') => {
    const source = fs.readFileSync(path.join(GADGET_DIR, file), 'utf8');
    const factor = units === 'mm' ? 25.4 : 1;
    const shapes = [];
    const loftline = {
      units,
      inch: factor,
      mm: units === 'inch' ? 1 / 25.4 : 1,
      material: { width: 48 * factor, height: 48 * factor, thickness: 0.75 * factor, zZero: 'top', safeZ: 0.25 * factor },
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
      addToolpath: () => 't0',
      message: () => {},
    };
    const sandbox = vm.createContext({ loftline, console: { log() {}, warn() {}, error() {} } });
    vm.runInContext(source, sandbox, { timeout: 2000 });
    return shapes;
  };

  // Regressions for BUG-8, BUG-9, BUG-10 in gadgets
  assert.throws(() => runGadget('hackrva-bench-dog-grid.js', { holeDiameter: 6, pitch: 2, margin: 3.5 }), /do not overlap/);
  assert.throws(() => runGadget('hackrva-bench-dog-grid.js', { boardWidth: Infinity, pitch: Infinity }), /finite number/);
  assert.throws(() => runGadget('hackrva-router-bit-tray.js', { halfCount: 4, clearance: 1.0 }), /holes overlap/);
  assert.throws(() => runGadget('hackrva-router-bit-tray.js', { margin: Infinity }), /finite number/);
  assert.throws(() => runGadget('hackrva-router-bit-tray.js', { halfCount: Number.NaN }), /finite number/);
  assert.throws(() => runGadget('hackrva-dogbone-box.js', { clearance: 1.5 }), /self-intersecting/);
  assert.throws(() => runGadget('hackrva-dogbone-box.js', { boxHeight: 2, thickness: 1.2 }), /too large for box dimensions/);
  assert.throws(() => runGadget('hackrva-dogbone-box.js', { boxWidth: Infinity, fingerWidth: Infinity }), /finite number/);

  // Seeded valid runs in both inch and mm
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

// ============================================================================
// Cluster 4: DOM & App State Machine Invariants
// ============================================================================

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

test('property: app state machine preserves verdict/textarea/file-meta/abort invariants across 120 seeded UI transitions', async () => {
  class FakeClassList {
    constructor() { this.set = new Set(); }
    add(...n) { n.forEach((x) => this.set.add(x)); }
    remove(...n) { n.forEach((x) => this.set.delete(x)); }
    toggle(n, f) {
      if (f === undefined) { if (this.set.has(n)) { this.set.delete(n); return false; } this.set.add(n); return true; }
      if (f) this.set.add(n); else this.set.delete(n);
      return Boolean(f);
    }
  }
  class FakeEl {
    constructor(tag, id = '') {
      this.tagName = tag.toUpperCase();
      this.id = id;
      this.className = '';
      this.classList = new FakeClassList();
      this.textContent = '';
      this.value = '';
      this.hidden = false;
      this.disabled = false;
      this.dataset = {};
      this.attributes = new Map();
      this.children = [];
      this.listeners = new Map();
      this.files = [];
    }
    get firstChild() { return this.children[0] ?? null; }
    appendChild(c) { this.children.push(c); return c; }
    removeChild(c) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); return c; }
    setAttribute(k, v) {
      const s = String(v);
      this.attributes.set(k, s);
      if (k === 'value') this.value = s;
    }
    getAttribute(k) { return this.attributes.get(k) ?? null; }
    addEventListener(t, fn) { if (!this.listeners.has(t)) this.listeners.set(t, []); this.listeners.get(t).push(fn); }
    dispatch(t, ev = {}) { for (const fn of this.listeners.get(t) ?? []) fn({ target: this, preventDefault() {}, ...ev }); }
    querySelectorAll() { return []; }
    closest() { return this; }
    focus() {}
    getBoundingClientRect() { return { left: 0, top: 0, width: 640, height: 400 }; }
    getContext() { return new Proxy({}, { get: (_t, p) => (p === 'canvas' ? this : () => {}), set: () => true }); }
  }

  const byId = new Map();
  for (const id of [
    'btn-gadgets', 'btn-theme', 'tab-linter', 'tab-templates', 'gadgets-drawer',
    'btn-gadgets-close', 'panel-linter', 'panel-templates', 'machine-select',
    'variant-wrap', 'variant-select', 'z-zero', 'setup-units', 'stock-thickness',
    'safe-z', 'spoilboard-allow', 'max-plunge', 'rpm-min', 'rpm-max',
    'btn-sample-clean', 'btn-sample-horror', 'gcode-file', 'file-meta',
    'gcode-input', 'btn-run-lint', 'btn-clear-gcode', 'verdict-banner',
    'verdict-title', 'verdict-sub', 'stat-errors', 'stat-warnings', 'stat-moves',
    'stat-time', 'stat-cut', 'stat-z', 'btn-zoom-in', 'btn-zoom-out',
    'btn-zoom-fit', 'toolpath-canvas', 'issues-list', 'template-picker',
    'tpl-title', 'tpl-desc', 'template-params', 'btn-dl-dxf', 'btn-dl-svg',
    'btn-copy-cutlist', 'tpl-dims', 'svg-preview', 'cutlist-wrap',
    'tpl-unit-in', 'tpl-unit-mm',
  ]) {
    byId.set(id, new FakeEl(id === 'toolpath-canvas' ? 'canvas' : id === 'gcode-input' ? 'textarea' : 'div', id));
  }

  const pendingReaders = [];
  let activeReader = null;
  class FakeFileReader {
    constructor() {
      this.result = null;
      this.onload = null;
      this.onerror = null;
      this.aborted = false;
      this.settled = false;
      this.file = null;
    }
    readAsText(file) {
      this.file = file;
      pendingReaders.push(this);
      activeReader = this;
    }
    abort() { this.aborted = true; }
    complete(text) { this.settled = true; this.result = text; this.onload?.(); }
    fail() { this.settled = true; this.onerror?.(); }
  }

  globalThis.window = { devicePixelRatio: 1, addEventListener() {}, removeEventListener() {} };
  globalThis.localStorage = { store: new Map(), getItem(k) { return this.store.get(k) ?? null; }, setItem(k, v) { this.store.set(k, v); } };
  globalThis.FileReader = FakeFileReader;
  globalThis.document = {
    documentElement: new FakeEl('html'),
    body: new FakeEl('body'),
    getElementById: (id) => byId.get(id) ?? null,
    createElement: (tag) => new FakeEl(tag),
    createTextNode: (t) => ({ nodeType: 3, textContent: t }),
  };

  await import(`../site/js/app.js?prop=${Date.now()}`);

  const rand = mulberry32(1010);
  const validGcode = 'G20 G90\nS16000 M3\nG0 Z0.25\nG1 X2 F60\nM5\nM30';
  const badGcode = 'G20 G90\nG0 Z-2\nM30';
  let fileSeq = 0;

  for (let step = 0; step < 120; step++) {
    const action = Math.floor(rand() * 10);
    const prevActive = activeReader;

    if (action === 0) {
      // Upload normal file (must abort any previous active reader and clear textarea/stats)
      fileSeq++;
      byId.get('gcode-file').files = [{ name: `job-${fileSeq}.nc`, size: 512 }];
      byId.get('gcode-file').dispatch('change');
      if (prevActive && !prevActive.settled) {
        assert.equal(prevActive.aborted, true, `step ${step}: prior reader was not aborted on new upload`);
      }
      assert.equal(byId.get('gcode-input').value, '');
      assert.match(byId.get('verdict-title').textContent, /Loading File/);
      assert.equal(byId.get('stat-moves').textContent, '0');
    } else if (action === 1) {
      // Upload oversized >10MB file (must abort active reader, reject without creating new reader, stay failed on Run)
      const countBefore = pendingReaders.length;
      byId.get('gcode-file').files = [{ name: `huge-${step}.nc`, size: 12 * 1024 * 1024 }];
      byId.get('gcode-file').dispatch('change');
      assert.equal(pendingReaders.length, countBefore);
      if (prevActive && !prevActive.settled) assert.equal(prevActive.aborted, true);
      activeReader = null;
      assert.equal(byId.get('gcode-input').value, '');
      assert.match(byId.get('verdict-title').textContent, /FILE TOO LARGE/);
      byId.get('btn-run-lint').dispatch('click');
      assert.match(byId.get('verdict-title').textContent, /FILE TOO LARGE/);
    } else if (action === 2 && pendingReaders.length > 0) {
      // Complete a random reader (possibly stale/aborted!)
      const r = pendingReaders[Math.floor(rand() * pendingReaders.length)];
      const beforeMeta = byId.get('file-meta').textContent;
      const beforeVal = byId.get('gcode-input').value;
      const isCurrent = r === activeReader && !r.aborted && !r.settled;
      r.complete(rand() < 0.5 ? validGcode : badGcode);
      if (!isCurrent) {
        assert.equal(byId.get('file-meta').textContent, beforeMeta, `step ${step}: stale reader overwrote file-meta`);
        assert.equal(byId.get('gcode-input').value, beforeVal, `step ${step}: stale reader overwrote textarea`);
      } else {
        activeReader = null;
        assert.ok(byId.get('file-meta').textContent.startsWith(r.file.name));
      }
    } else if (action === 3 && pendingReaders.length > 0) {
      // Fail a random reader (possibly stale!)
      const r = pendingReaders[Math.floor(rand() * pendingReaders.length)];
      const beforeTitle = byId.get('verdict-title').textContent;
      const isCurrent = r === activeReader && !r.aborted && !r.settled;
      r.fail();
      if (!isCurrent) {
        assert.equal(byId.get('verdict-title').textContent, beforeTitle, `step ${step}: stale error overwrote verdict`);
      } else {
        activeReader = null;
        assert.match(byId.get('verdict-title').textContent, /FILE READ FAILED/);
        assert.equal(byId.get('gcode-input').value, '');
      }
    } else if (action === 4) {
      // User edits textarea -> must NEVER leave PASS verdict standing
      byId.get('gcode-input').value = rand() < 0.3 ? '' : badGcode;
      byId.get('gcode-input').dispatch('input');
      if (prevActive && !prevActive.settled) assert.equal(prevActive.aborted, true);
      activeReader = null;
      assert.ok(!byId.get('verdict-title').textContent.includes('PASS'));
      assert.equal(byId.get('stat-moves').textContent, '0');
    } else if (action === 5) {
      // Clear button
      byId.get('btn-clear-gcode').dispatch('click');
      if (prevActive && !prevActive.settled) assert.equal(prevActive.aborted, true);
      activeReader = null;
      assert.equal(byId.get('gcode-input').value, '');
      assert.equal(byId.get('file-meta').textContent, 'No file loaded');
      assert.equal(byId.get('verdict-title').textContent, 'Ready to Check');
    } else if (action === 6) {
      // Load clean sample
      byId.get('btn-sample-clean').dispatch('click');
      if (prevActive && !prevActive.settled) assert.equal(prevActive.aborted, true);
      activeReader = null;
      assert.match(byId.get('verdict-title').textContent, /PASS/);
    } else if (action === 7) {
      // Load horror sample
      byId.get('btn-sample-horror').dispatch('click');
      if (prevActive && !prevActive.settled) assert.equal(prevActive.aborted, true);
      activeReader = null;
      assert.match(byId.get('verdict-title').textContent, /STOP/);
    } else if (action === 8) {
      // Invalid setup value + Run -> if source exists & not blocked, must fail with INVALID SETUP
      const hadBlocked = /Loading File|FILE TOO LARGE|FILE READ FAILED/.test(byId.get('verdict-title').textContent);
      const hasText = Boolean(byId.get('gcode-input').value.trim());
      byId.get('stock-thickness').value = rand() < 0.5 ? '' : '-1';
      byId.get('btn-run-lint').dispatch('click');
      if (!hadBlocked && hasText) {
        assert.match(byId.get('verdict-title').textContent, /INVALID SETUP/);
      }
      byId.get('stock-thickness').value = '0.75';
    } else {
      // Template preview with hostile overflow vs recovery
      const params = byId.get('template-params').children;
      if (params.length > 0) {
        const input = params[0].children[1];
        const prev = input.value;
        input.value = '1e308';
        input.dispatch('input');
        assert.equal(byId.get('btn-dl-dxf').disabled, true);
        assert.equal(byId.get('btn-dl-svg').disabled, true);
        assert.equal(byId.get('btn-copy-cutlist').disabled, true);
        assert.equal(byId.get('cutlist-wrap').children.length, 0);
        input.value = prev;
        input.dispatch('input');
        assert.equal(byId.get('btn-dl-dxf').disabled, false);
        const img = byId.get('svg-preview').children[0];
        assert.equal(img?.tagName, 'IMG');
        const decodedSvg = decodeURIComponent((img.getAttribute('src') ?? '').replace(/^data:image\/svg\+xml,/, ''));
        assert.ok(
          decodedSvg.includes('<circle ') || decodedSvg.includes('<polygon '),
          'preview SVG must contain rendered template geometry',
        );
      }
    }

    // Global invariant after EVERY transition: PASS verdict requires non-empty textarea and moves > 0
    if (byId.get('verdict-title').textContent.includes('PASS')) {
      assert.ok(byId.get('gcode-input').value.trim().length > 0, `step ${step}: PASS with empty textarea`);
      assert.ok(Number(byId.get('stat-moves').textContent) > 0, `step ${step}: PASS with 0 moves`);
    }
  }
});
