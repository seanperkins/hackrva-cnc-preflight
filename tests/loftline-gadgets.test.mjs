import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';

const GADGET_DIR = path.resolve(import.meta.dirname, '..', 'site', 'gadgets');
const GADGET_FILES = [
  'hackrva-bench-dog-grid.js',
  'hackrva-router-bit-tray.js',
  'hackrva-dogbone-box.js',
];

const VALID_KINDS = new Set([
  'profile', 'pocket', 'drill', 'holeMill', 'engrave', 'chamfer',
  'vcarve', 'prism', 'fluting', 'texture', 'moulding', 'straightInlay',
]);

function tokenize(s) {
  const out = [];
  let cur = '';
  let quoted = false;
  let hadQuotes = false;
  for (const ch of s) {
    if (ch === '"') {
      quoted = !quoted;
      hadQuotes = true;
      continue;
    }
    if (/\s/.test(ch) && !quoted) {
      if (cur || hadQuotes) out.push(cur);
      cur = '';
      hadQuotes = false;
      continue;
    }
    cur += ch;
  }
  if (cur || hadQuotes) out.push(cur);
  return out;
}

function parseGadgetHeader(source) {
  let name = null;
  let description = [];
  const params = [];
  const problems = [];

  for (const raw of source.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    if (!line.startsWith('//')) break;
    const body = line.slice(2).trim();
    if (!body.startsWith('@')) continue;
    const tokens = tokenize(body.slice(1));
    const tag = tokens[0]?.toLowerCase();
    const rest = tokens.slice(1);
    if (tag === 'name') {
      name = rest.join(' ');
    } else if (tag === 'description') {
      description.push(rest.join(' '));
    } else if (tag === 'param') {
      if (rest.length < 3) {
        problems.push(`Malformed @param: ${line}`);
        continue;
      }
      const [pName, rawType, dflt, ...labelParts] = rest;
      const type = rawType.toLowerCase();
      let kind = type;
      let options = null;
      let defaultText = dflt;
      if (type === 'choice') {
        options = dflt.split('|').filter(Boolean);
        defaultText = options[0] ?? '';
      } else if (!['number', 'length', 'integer', 'int', 'bool', 'boolean', 'text', 'string'].includes(type)) {
        problems.push(`Unknown type ${rawType} for ${pName}`);
        continue;
      }
      params.push({
        name: pName,
        kind: kind === 'int' ? 'integer' : kind === 'boolean' ? 'bool' : kind,
        options,
        defaultText,
        label: labelParts.join(' ') || pName,
      });
    }
  }

  return { name, description: description.join(' '), params, problems };
}

function defaultValuesForUnits(params, units) {
  const factor = units === 'mm' ? 25.4 : 1;
  const out = {};
  for (const p of params) {
    if (p.kind === 'length') out[p.name] = Number(p.defaultText) * factor;
    else if (p.kind === 'number') out[p.name] = Number(p.defaultText);
    else if (p.kind === 'integer') out[p.name] = Math.trunc(Number(p.defaultText));
    else if (p.kind === 'bool') out[p.name] = ['true', 'yes', '1', 'on'].includes(p.defaultText.toLowerCase());
    else out[p.name] = p.defaultText;
  }
  return out;
}

function runGadgetInMockHost(source, units = 'inch') {
  const header = parseGadgetHeader(source);
  const params = defaultValuesForUnits(header.params, units);
  const shapes = [];
  const toolpaths = [];
  const layers = [{ id: 'layer-0', name: 'Layer 1', color: '#000000' }];
  const logs = [];
  const messages = [];
  let seq = 0;
  const nextId = (prefix) => `${prefix}-${++seq}`;

  const ensureLayer = (name, color = '#FFFFFF') => {
    const existing = layers.find((l) => l.name.toLowerCase() === String(name).toLowerCase());
    if (existing) return existing.id;
    const id = nextId('layer');
    layers.push({ id, name: String(name), color });
    return id;
  };

  class PathBuilder {
    constructor() {
      this.start = null;
      this.segments = [];
      this.closed = false;
    }
    moveTo(x, y) {
      assert.equal(this.start, null, 'moveTo starts a path');
      assert.ok(Number.isFinite(x) && Number.isFinite(y));
      this.start = [x, y];
      return this;
    }
    lineTo(x, y) {
      assert.ok(this.start, 'call moveTo first');
      assert.ok(Number.isFinite(x) && Number.isFinite(y));
      this.segments.push({ line: [x, y] });
      return this;
    }
    arcTo(x, y, cx, cy, clockwise) {
      assert.ok(this.start, 'call moveTo first');
      this.segments.push({ arc: [x, y], center: [cx, cy], clockwise: Boolean(clockwise) });
      return this;
    }
    curveTo(c1x, c1y, c2x, c2y, x, y) {
      assert.ok(this.start, 'call moveTo first');
      this.segments.push({ cubic: [x, y], c1: [c1x, c1y], c2: [c2x, c2y] });
      return this;
    }
    close() {
      this.closed = true;
      return this;
    }
  }

  const loftline = Object.freeze({
    units,
    inch: units === 'inch' ? 1 : 25.4,
    mm: units === 'inch' ? 1 / 25.4 : 1,
    material: {
      width: units === 'inch' ? 48 : 1220,
      height: units === 'inch' ? 48 : 1220,
      thickness: units === 'inch' ? 0.75 : 18,
      zZero: 'top',
      safeZ: units === 'inch' ? 0.25 : 6,
    },
    params,
    variables: {},
    layer: ensureLayer,
    layers: () => [...layers],
    shapes: () => [...shapes],
    selection: () => [],
    tools: () => [{ id: 'tool-1', name: '1/4" End Mill', number: 1, kind: 'endMill', diameter: units === 'inch' ? 0.25 : 6.35 }],
    path: () => new PathBuilder(),
    rectangle: (x, y, w, h, opts = {}) => {
      assert.ok(w > 0 && h > 0, 'rectangle dimensions must be positive');
      if (opts.layer) ensureLayer(opts.layer);
      const id = nextId('shape');
      shapes.push({ id, kind: 'rectangle', x, y, w, h, opts });
      return id;
    },
    circle: (cx, cy, r, opts = {}) => {
      assert.ok(r > 0, 'circle radius must be positive');
      if (opts.layer) ensureLayer(opts.layer);
      const id = nextId('shape');
      shapes.push({ id, kind: 'circle', cx, cy, r, opts });
      return id;
    },
    polyline: (points, opts = {}) => {
      assert.ok(Array.isArray(points) && points.length >= 2, 'polyline needs >= 2 points');
      if (opts.layer) ensureLayer(opts.layer);
      const id = nextId('shape');
      shapes.push({ id, kind: 'polyline', points, opts });
      return id;
    },
    addShape: (paths, opts = {}) => {
      assert.ok(Array.isArray(paths) && paths.length >= 1, 'addShape needs at least 1 path');
      for (const pb of paths) {
        assert.ok(pb instanceof PathBuilder && pb.start && pb.segments.length > 0);
      }
      if (opts.layer) ensureLayer(opts.layer);
      const id = nextId('shape');
      shapes.push({ id, kind: 'vector', paths, opts });
      return id;
    },
    addToolpath: (kind, ids, opts = {}) => {
      assert.ok(VALID_KINDS.has(kind), `invalid toolpath kind: ${kind}`);
      assert.ok(Array.isArray(ids) && ids.length > 0, 'toolpath needs shape ids');
      const known = new Set(shapes.map((s) => s.id));
      for (const id of ids) {
        assert.ok(known.has(id), `unknown shape id ${id}`);
      }
      if (opts.depth !== undefined) assert.ok(opts.depth >= 0, 'depth must be >= 0');
      if (opts.side !== undefined) {
        assert.equal(kind, 'profile', 'side applies only to profile toolpaths');
        assert.ok(['outside', 'inside', 'on'].includes(opts.side));
      }
      const id = nextId('tp');
      toolpaths.push({ id, kind, ids, opts });
      return id;
    },
    log: (...args) => logs.push(args.join(' ')),
    message: (text) => messages.push(String(text)),
  });

  // Strict sandbox matching LoftLine's JavaScriptCore host (no Node require/fetch/process).
  const sandbox = vm.createContext({
    loftline,
    console: { log: loftline.log, warn: loftline.log, error: loftline.log },
  });
  vm.runInContext(source, sandbox, { timeout: 2000 });

  return { header, shapes, toolpaths, layers, logs, messages };
}

for (const file of GADGET_FILES) {
  test(`LoftLine gadget ${file} parses and runs cleanly in inch and mm mock hosts`, () => {
    const source = fs.readFileSync(path.join(GADGET_DIR, file), 'utf8');
    const inchRun = runGadgetInMockHost(source, 'inch');
    const mmRun = runGadgetInMockHost(source, 'mm');

    assert.ok(inchRun.header.name, `${file} missing @name`);
    assert.ok(inchRun.header.description, `${file} missing @description`);
    assert.equal(inchRun.header.problems.length, 0, `${file} header problems: ${inchRun.header.problems}`);
    assert.ok(inchRun.header.params.length >= 4, `${file} should declare configurable @param inputs`);

    assert.ok(inchRun.shapes.length > 0, `${file} drew no shapes (inch)`);
    assert.ok(inchRun.toolpaths.length > 0, `${file} created no toolpaths (inch)`);
    assert.ok(inchRun.messages.length > 0, `${file} reported no summary message`);

    assert.equal(mmRun.shapes.length, inchRun.shapes.length, `${file} shape count changed between inch & mm`);
    assert.equal(mmRun.toolpaths.length, inchRun.toolpaths.length, `${file} toolpath count changed between inch & mm`);
  });
}

test('regression [deslop #1]: hackrva-dogbone-box.js relief arcs reach slot corners into solid', () => {
  const source = fs.readFileSync(path.join(GADGET_DIR, 'hackrva-dogbone-box.js'), 'utf8');
  const run = runGadgetInMockHost(source, 'inch');
  // Front panel (index 1) has bottom slots; collect vertices from its PathBuilder
  const front = run.shapes[1];
  const pb = front.paths[0];
  const pts = [pb.start, ...pb.segments.map((s) => s.line)];
  assert.ok(pts.length > 30, `expected dogbone arc vertices on Front panel, got ${pts.length}`);
  // Slot bottom corners live at y = T = 0.5 (+ panel offset T = 0.5 -> 1.0) and slightly above if dipping inward.
  // Verify the bottom panel edge dips strictly to the slot bottom corner line (no clipped short-of-corner fillet).
  const bottomArcPts = pts.filter(([, y]) => y >= 0.45 && y <= 1.05);
  assert.ok(bottomArcPts.length >= 10, 'expected bottom slot relief vertices');
  // Compute convex hull extrema along X/Y: a non-inverted dogbone arc sits at/beyond the sharp corner y=1.0
  // on the slot bottom wall (or closer to interior solid y > 1.0).
  const slotMaxY = Math.max(...pts.filter(([, y]) => y > 0.9 && y < 1.2).map(([, y]) => y));
  assert.ok(slotMaxY >= 1.0 + 0.03, `expected relief arc to overcut past slot bottom y=1.0 into solid, got ${slotMaxY}`);
  // Also verify every internal concave corner direction by checking top-row slot side relief (Left panel, index 3)
  const left = run.shapes[3];
  const lpb = left.paths[0];
  const lpts = [lpb.start, ...lpb.segments.map((s) => s.line)];
  const minPanelX = Math.min(...lpts.map(([x]) => x));
  const maxPanelX = Math.max(...lpts.map(([x]) => x));
  assert.ok(maxPanelX > minPanelX + 5);
  // Check that both left-edge and right-edge slot corners have arc points reaching the exact inner wall
  const leftWallXs = lpts.filter(([x]) => x > minPanelX + 0.4 && x < minPanelX + 0.65).map(([x]) => x);
  const rightWallXs = lpts.filter(([x]) => x < maxPanelX - 0.4 && x > maxPanelX - 0.65).map(([x]) => x);
  assert.ok(leftWallXs.length > 0 && rightWallXs.length > 0, 'expected left & right slot wall vertices');
});

test('regression [PENTEST-5]: all 3 LoftLine gadgets reject unbounded loops before allocating', () => {
  const runWithOverrides = (file, overrides) => {
    const source = fs.readFileSync(path.join(GADGET_DIR, file), 'utf8');
    const header = parseGadgetHeader(source);
    const params = { ...defaultValuesForUnits(header.params, 'inch'), ...overrides };
    const loftline = {
      units: 'inch',
      inch: 1,
      mm: 1 / 25.4,
      material: { width: 48, height: 48, thickness: 0.75, zZero: 'top', safeZ: 0.25 },
      params,
      layer: () => 'l0',
      rectangle: () => 's0',
      circle: () => 's1',
      addShape: () => 's2',
      path: () => ({ moveTo() { return this; }, lineTo() { return this; }, close() { return this; } }),
      addToolpath: () => 't0',
      message: () => {},
    };
    const sandbox = vm.createContext({ loftline, console: { log() {}, warn() {}, error() {} } });
    vm.runInContext(source, sandbox, { timeout: 2000 });
  };

  assert.throws(() => runWithOverrides('hackrva-bench-dog-grid.js', { boardWidth: 50000, boardHeight: 50000, pitch: 1 }), /1600-hole safety limit/);
  assert.throws(() => runWithOverrides('hackrva-bench-dog-grid.js', { margin: 0.1, holeDiameter: 0.75 }), /at least half/);
  assert.throws(() => runWithOverrides('hackrva-router-bit-tray.js', { halfCount: 1e7 }), /200-hole per row limit/);
  assert.throws(() => runWithOverrides('hackrva-dogbone-box.js', { boxWidth: 1e5, fingerWidth: 0.15 }), /99 safety limit/);
});
