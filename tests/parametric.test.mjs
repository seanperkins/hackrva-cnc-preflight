import assert from 'node:assert/strict';
import test from 'node:test';
import { applyDogbones, computeDogboneCorner, polygonSignedArea } from '../site/js/parametric/dogbone.js';
import { formatCutList, toDxfR12, toSvg } from '../site/js/parametric/dxf.js';
import { TEMPLATES } from '../site/js/parametric/templates.js';

function assertValidDxfR12(dxfText, expectedInsUnits) {
  assert.ok(dxfText.includes('HEADER'), 'DXF missing HEADER');
  assert.ok(dxfText.includes('AC1009'), 'DXF missing AC1009 R12 version');
  assert.ok(dxfText.includes(`$INSUNITS\r\n70\r\n${expectedInsUnits}`), `DXF missing $INSUNITS ${expectedInsUnits}`);
  assert.ok(dxfText.includes('TABLES'), 'DXF missing TABLES');
  assert.ok(dxfText.includes('ENTITIES'), 'DXF missing ENTITIES');
  assert.ok(dxfText.trimEnd().endsWith('EOF'), 'DXF missing trailing EOF');
  assert.ok(!dxfText.includes('NaN'), 'DXF contains NaN');
  assert.ok(!dxfText.includes('Infinity'), 'DXF contains Infinity');

  const lines = dxfText.split(/\r?\n/);
  const sectionStarts = lines.filter((l) => l === 'SECTION').length;
  const sectionEnds = lines.filter((l) => l === 'ENDSEC').length;
  assert.equal(sectionStarts, sectionEnds, 'DXF SECTION / ENDSEC mismatch');

  const polyCount = lines.filter((l) => l === 'POLYLINE').length;
  const seqEndCount = lines.filter((l) => l === 'SEQEND').length;
  assert.equal(polyCount, seqEndCount, 'DXF POLYLINE / SEQEND mismatch');
}

function assertValidSvg(svgText) {
  assert.ok(svgText.startsWith('<svg '), 'SVG missing root tag');
  assert.ok(svgText.includes('xmlns="http://www.w3.org/2000/svg"'));
  assert.ok(svgText.trimEnd().endsWith('</svg>'));
  assert.ok(!svgText.includes('NaN'), 'SVG contains NaN');
  assert.ok(!svgText.includes('Infinity'), 'SVG contains Infinity');
}

test('regression [deslop #1]: dogbone arc sweeps into solid and reaches corner across all 4 rotations', () => {
  const bitD = 0.25;
  const r = bitD / 2;
  const rot = ([x, y], k) => {
    let rx = x;
    let ry = y;
    for (let i = 0; i < k; i++) [rx, ry] = [-ry, rx];
    return [rx, ry];
  };

  for (let k = 0; k < 4; k++) {
    // Unclamped 90° internal corner
    const prev = rot([0, 0], k);
    const curr = rot([2, 0], k);
    const next = rot([2, -2], k);
    const relief = computeDogboneCorner(prev, curr, next, bitD, 1);
    assert.ok(relief, `expected relief at rotation ${k}`);
    const distToCorner = Math.hypot(relief.center[0] - curr[0], relief.center[1] - curr[1]);
    assert.ok(Math.abs(distToCorner - r) < 1e-9);
    assert.ok(Math.abs(Math.hypot(relief.entry[0] - relief.center[0], relief.entry[1] - relief.center[1]) - r) < 1e-9);
    assert.ok(Math.abs(Math.hypot(relief.exit[0] - relief.center[0], relief.exit[1] - relief.center[1]) - r) < 1e-9);
    const projections = relief.arcPoints.map(
      ([px, py]) => (px - curr[0]) * relief.uSolid[0] + (py - curr[1]) * relief.uSolid[1],
    );
    const maxProj = Math.max(...projections);
    assert.ok(maxProj >= -1e-6, `unclamped rot ${k} did not reach corner along uSolid (max=${maxProj})`);
    assert.ok(Math.min(...projections) >= -r - 1e-6, `unclamped rot ${k} swept through air side (min=${Math.min(...projections)})`);

    // Clamped narrow-edge 90° internal corner
    const cPrev = rot([1.8, 0], k);
    const cNext = rot([2, -0.2], k);
    const cRelief = computeDogboneCorner(cPrev, curr, cNext, bitD, 1);
    assert.ok(cRelief, `expected clamped relief at rotation ${k}`);
    const cMax = Math.max(
      ...cRelief.arcPoints.map(([px, py]) => (px - curr[0]) * cRelief.uSolid[0] + (py - curr[1]) * cRelief.uSolid[1]),
    );
    assert.ok(cMax >= -1e-6, `clamped rot ${k} did not reach corner along uSolid (max=${cMax})`);
  }
});

test('regression [chaos #7]: bench dog grid rejects margins smaller than hole radius', () => {
  const grid = TEMPLATES.find((t) => t.id === 'bench-dog-grid');
  assert.throws(
    () => grid.generate({ boardWidth: 100, boardHeight: 100, margin: 2, pitch: 48, holeDiameter: 20 }, 'mm'),
    /at least half the dog hole diameter/,
  );
  const valid = grid.generate({ boardWidth: 100, boardHeight: 100, margin: 12, pitch: 48, holeDiameter: 20 }, 'mm');
  for (const ent of valid.entities) {
    if (ent.type === 'circle') {
      assert.ok(ent.cx - ent.r >= 0 && ent.cx + ent.r <= 100);
      assert.ok(ent.cy - ent.r >= 0 && ent.cy + ent.r <= 100);
    }
  }
});

test('applyDogbones detects only concave corners on notched CCW polygon', () => {
  // L-shaped CCW outer contour: 5 convex corners + 1 concave corner at (5, 5)
  const lShape = [
    [0, 0],
    [10, 0],
    [10, 5],
    [5, 5],
    [5, 10],
    [0, 10],
  ];
  assert.ok(polygonSignedArea(lShape) > 0);
  const res = applyDogbones(lShape, 0.25);
  assert.equal(res.reliefs.length, 1);
  assert.deepEqual(res.reliefs[0].corner, [5, 5]);
});

test('all 5 templates produce valid DXF R12, SVG, and cut lists in both inches and mm', () => {
  assert.equal(TEMPLATES.length, 5);

  for (const tpl of TEMPLATES) {
    for (const units of ['inch', 'mm']) {
      const values = {};
      for (const p of tpl.params) {
        values[p.key] = units === 'inch' ? p.defaultIn : p.defaultMm;
      }
      const drawing = tpl.generate(values, units);
      assert.ok(drawing.entities.length >= 2, `${tpl.id} (${units}) should draw entities`);
      assert.ok(drawing.width > 0 && drawing.height > 0);
      assert.ok(drawing.cutList.length >= 1);

      const dxf = toDxfR12(drawing);
      assertValidDxfR12(dxf, units === 'inch' ? 1 : 4);

      const svg = toSvg(drawing);
      assertValidSvg(svg);

      const cutList = formatCutList(drawing);
      assert.ok(cutList.includes(tpl.name));
    }
  }
});

test('dogbone box supports 5-panel open top and 6-panel closed lid with reliefs', () => {
  const box = TEMPLATES.find((t) => t.id === 'dogbone-finger-box');
  const open = box.generate({ boxWidth: 10, boxDepth: 6, boxHeight: 4, thickness: 0.5, fingerWidth: 1, clearance: 0.01, bitDiameter: 0.25, includeLid: 0 }, 'inch');
  const closed = box.generate({ boxWidth: 10, boxDepth: 6, boxHeight: 4, thickness: 0.5, fingerWidth: 1, clearance: 0.01, bitDiameter: 0.25, includeLid: 1 }, 'inch');
  assert.equal(open.entities.length, 5);
  assert.equal(closed.entities.length, 6);
  const reliefRow = closed.cutList.find((r) => r.item.includes('Dogbone'));
  assert.ok(reliefRow && reliefRow.qty > 0, 'expected dogbone reliefs on box panels');
});

test('regression [EXE-6]: parametric generators reject unbounded counts/dimensions before allocating', () => {
  const tray = TEMPLATES.find((t) => t.id === 'router-bit-tray');
  assert.throws(
    () => tray.generate({ halfCount: 1e9, quarterCount: 0, eighthCount: 0, er20Count: 0, clearance: 0.02, margin: 0.75 }, 'inch'),
    /exceeds the safe browser limit/,
  );

  const dogGrid = TEMPLATES.find((t) => t.id === 'bench-dog-grid');
  assert.throws(
    () => dogGrid.generate({ boardWidth: 1e6, boardHeight: 1e6, holeDiameter: 0.75, pitch: 4, margin: 1 }, 'inch'),
    /exceeds the safe browser limit/,
  );

  const box = TEMPLATES.find((t) => t.id === 'dogbone-finger-box');
  assert.throws(
    () => box.generate({ boxWidth: 1e6, boxDepth: 6, boxHeight: 4, thickness: 0.5, fingerWidth: 1, clearance: 0.01, bitDiameter: 0.25, includeLid: 1 }, 'inch'),
    /exceeds the safe browser limit/,
  );

  const clamps = TEMPLATES.find((t) => t.id === 'avid-holddown-clamps');
  assert.throws(
    () => clamps.generate({ clampLength: 5, clampWidth: 1.5, slotWidth: 0.34, camRadius: 1.1, quantity: 1e9 }, 'inch'),
    /exceeds the safe browser limit/,
  );

  const divider = TEMPLATES.find((t) => t.id === 'cross-lap-divider');
  assert.throws(
    () => divider.generate({ panelWidth: 18, panelHeight: 14, slotCount: 1e9, thickness: 0.75, clearance: 0.015, bitDiameter: 0.25 }, 'inch'),
    /exceeds the safe browser limit/,
  );
});

test('regression [EXE-6 follow-up]: cross-lap divider rejects overlapping slots and reliefs', () => {
  const divider = TEMPLATES.find((t) => t.id === 'cross-lap-divider');
  assert.throws(
    () => divider.generate({ panelWidth: 18, panelHeight: 14, slotCount: 24, thickness: 0.75, clearance: 0.015, bitDiameter: 0.25 }, 'inch'),
    /exceeds the safe browser limit/,
  );
  assert.throws(
    () => divider.generate({ panelWidth: 6, panelHeight: 14, slotCount: 8, thickness: 0.75, clearance: 0.015, bitDiameter: 0.25 }, 'inch'),
    /Slots overlap or leave too little wall/,
  );
});

test('regression [PENTEST-4]: toDxfR12 rejects CR/LF and invalid DXF layer names', () => {
  assert.throws(() => {
    toDxfR12({
      title: 'Injected',
      units: 'mm',
      entities: [{ type: 'circle', layer: 'DRILL\r\n0\r\nENDSEC\r\n0\r\nEOF', cx: 0, cy: 0, r: 5 }],
    });
  }, /Invalid DXF\/SVG layer name/);
});

test('toDxfR12 rejects non-finite coordinates instead of emitting NaN', () => {
  assert.throws(() => {
    toDxfR12({
      title: 'Bad',
      units: 'mm',
      entities: [{ type: 'circle', layer: 'DRILL', cx: Number.NaN, cy: 0, r: 5 }],
    });
  }, /Invalid DXF\/SVG coordinate/);
});
