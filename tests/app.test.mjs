import assert from 'node:assert/strict';
import test from 'node:test';

class FakeClassList {
  constructor(owner) {
    this.owner = owner;
    this.set = new Set();
  }
  add(...names) { names.forEach((n) => this.set.add(n)); }
  remove(...names) { names.forEach((n) => this.set.delete(n)); }
  toggle(name, force) {
    if (force === undefined) {
      if (this.set.has(name)) { this.set.delete(name); return false; }
      this.set.add(name); return true;
    }
    if (force) this.set.add(name);
    else this.set.delete(name);
    return Boolean(force);
  }
  contains(name) { return this.set.has(name); }
}

class FakeElement {
  constructor(tag, id = '') {
    this.tagName = tag.toUpperCase();
    this.nodeName = tag.toLowerCase();
    this.id = id;
    this.className = '';
    this.classList = new FakeClassList(this);
    this.textContent = '';
    this.value = '';
    this.hidden = false;
    this.disabled = false;
    this.dataset = {};
    this.attributes = new Map();
    this.children = [];
    this.listeners = new Map();
    this.style = {};
    this.files = [];
  }
  get firstChild() { return this.children[0] ?? null; }
  appendChild(child) { this.children.push(child); return child; }
  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx >= 0) this.children.splice(idx, 1);
    return child;
  }
  setAttribute(k, v) {
    const s = String(v);
    this.attributes.set(k, s);
    if (k === 'value') this.value = s;
  }
  getAttribute(k) { return this.attributes.get(k) ?? null; }
  addEventListener(type, fn) {
    if (!this.listeners.has(type)) this.listeners.set(type, []);
    this.listeners.get(type).push(fn);
  }
  dispatch(type, event = {}) {
    const list = this.listeners.get(type) ?? [];
    for (const fn of list) fn({ target: this, preventDefault() {}, ...event });
  }
  querySelectorAll() { return []; }
  closest() { return this; }
  focus() {}
  getBoundingClientRect() { return { left: 0, top: 0, width: 640, height: 400 }; }
  getContext() {
    return new Proxy({}, {
      get: (_t, prop) => (prop === 'canvas' ? this : () => {}),
      set: () => true,
    });
  }
}

function installFakeDom() {
  const byId = new Map();
  const make = (id, tag = 'div') => {
    const el = new FakeElement(tag, id);
    byId.set(id, el);
    return el;
  };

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
    const tag = id === 'toolpath-canvas' ? 'canvas' : id === 'gcode-input' ? 'textarea' : 'div';
    make(id, tag);
  }

  const readers = [];
  class FakeFileReader {
    constructor() {
      this.result = null;
      this.onload = null;
      this.onerror = null;
      this.aborted = false;
      this.settled = false;
      this.file = null;
      readers.push(this);
    }
    readAsText(file) { this.file = file; }
    abort() { this.aborted = true; }
    complete(text) {
      this.settled = true;
      this.result = text;
      this.onload?.();
    }
    fail() {
      this.settled = true;
      this.onerror?.();
    }
  }

  globalThis.window = {
    devicePixelRatio: 1,
    addEventListener() {},
    removeEventListener() {},
  };
  globalThis.localStorage = {
    store: new Map(),
    getItem(k) { return this.store.get(k) ?? null; },
    setItem(k, v) { this.store.set(k, v); },
  };
  globalThis.FileReader = FakeFileReader;
  globalThis.document = {
    documentElement: new FakeElement('html'),
    body: new FakeElement('body'),
    getElementById: (id) => byId.get(id) ?? null,
    createElement: (tag) => new FakeElement(tag),
    createTextNode: (text) => ({ nodeType: 3, textContent: text }),
  };

  return { byId, readers };
}

test('app handlers keep verdict, file reads, templates, and setup checks fail-closed', async () => {
  const { byId, readers } = installFakeDom();
  await import(`../site/js/app.js?t=${Date.now()}`);

  // Startup sample passes, editing/pasting invalidates stale PASS verdict immediately
  assert.match(byId.get('verdict-title').textContent, /PASS/);
  assert.notEqual(byId.get('stat-moves').textContent, '0');
  byId.get('gcode-input').value = 'G20 G90\nG0 Z-1';
  byId.get('gcode-input').dispatch('input');
  assert.equal(byId.get('verdict-title').textContent, 'Changes Not Checked');
  assert.equal(byId.get('stat-moves').textContent, '0');
  assert.equal(byId.get('issues-list').children.length, 0);

  // Running on comments / % only shows NO MOVES verdict, not PASS
  byId.get('gcode-input').value = '%\n(only a comment)\n%';
  byId.get('btn-run-lint').dispatch('click');
  assert.match(byId.get('verdict-title').textContent, /NO MOVES/);

  // Pending file immediately clears prior verdict/textarea/stats
  const fileInput = byId.get('gcode-file');
  fileInput.files = [{ name: 'A.nc', size: 100 }];
  fileInput.dispatch('change');
  assert.equal(byId.get('gcode-input').value, '');
  assert.match(byId.get('verdict-title').textContent, /Loading File/);
  assert.equal(byId.get('stat-moves').textContent, '0');
  byId.get('btn-run-lint').dispatch('click');
  assert.match(byId.get('verdict-title').textContent, /Loading File/);

  fileInput.files = [{ name: 'B.nc', size: 200 }];
  fileInput.dispatch('change');
  const [readerA, readerB] = readers.slice(-2);
  assert.equal(readerA.aborted, true);
  readerB.complete('G20 G90\nM3 S16000\nG0 Z0.25\nG1 X1 F30\nM5\nM30');
  readerA.complete('STALE A CONTENT');
  assert.match(byId.get('file-meta').textContent, /^B\.nc/);
  assert.ok(!byId.get('gcode-input').value.includes('STALE A'));

  // Clear while file C is in flight aborts C and ignores C completion
  fileInput.files = [{ name: 'C.nc', size: 300 }];
  fileInput.dispatch('change');
  const readerC = readers[readers.length - 1];
  byId.get('btn-clear-gcode').dispatch('click');
  assert.equal(readerC.aborted, true);
  readerC.complete('G20 G90\nG0 X5');
  assert.equal(byId.get('gcode-input').value, '');
  assert.equal(byId.get('file-meta').textContent, 'No file loaded');

  // FileReader error clears source and stays failed when Run is clicked
  byId.get('btn-sample-clean').dispatch('click');
  assert.match(byId.get('verdict-title').textContent, /PASS/);
  fileInput.files = [{ name: 'BROKEN.nc', size: 400 }];
  fileInput.dispatch('change');
  const readerBroken = readers[readers.length - 1];
  readerBroken.fail();
  assert.equal(byId.get('gcode-input').value, '');
  assert.match(byId.get('verdict-title').textContent, /FILE READ FAILED/);
  assert.match(byId.get('file-meta').textContent, /BROKEN\.nc/);
  byId.get('btn-run-lint').dispatch('click');
  assert.match(byId.get('verdict-title').textContent, /FILE READ FAILED/);
  assert.equal(byId.get('stat-moves').textContent, '0');

  // Router Bit Tray 1e9 count shows recoverable error and disables exports
  const chips = byId.get('template-picker').children;
  const trayChip = chips.find((c) => c.textContent.includes('Router Bit'));
  assert.ok(trayChip);
  trayChip.dispatch('click');
  const firstLabel = byId.get('template-params').children[0];
  const firstInput = firstLabel.children[1];
  firstInput.value = '1e9';
  firstInput.dispatch('input');
  assert.equal(byId.get('btn-dl-dxf').disabled, true);
  assert.equal(byId.get('btn-dl-svg').disabled, true);
  assert.equal(byId.get('btn-copy-cutlist').disabled, true);
  assert.equal(byId.get('tpl-dims').textContent, 'Input out of range');
  // Recoverable when user fixes the value
  firstInput.value = '6';
  firstInput.dispatch('input');
  assert.equal(byId.get('btn-dl-dxf').disabled, false);
  assert.equal(byId.get('btn-dl-svg').disabled, false);
  assert.equal(byId.get('btn-copy-cutlist').disabled, false);
  const previewImg = byId.get('svg-preview').children[0];
  assert.equal(previewImg?.tagName, 'IMG');
  assert.match(previewImg.getAttribute('src') ?? '', /^data:image\/svg\+xml,/);
  assert.ok(previewImg.getAttribute('alt'));

  // Overflowing Tray Border (1e308) fails through the recoverable error path
  const marginLabel = byId.get('template-params').children[5];
  const marginInput = marginLabel.children[1];
  marginInput.value = '1e308';
  marginInput.dispatch('input');
  assert.equal(byId.get('btn-dl-dxf').disabled, true);
  assert.equal(byId.get('btn-dl-svg').disabled, true);
  assert.equal(byId.get('btn-copy-cutlist').disabled, true);
  assert.equal(byId.get('tpl-dims').textContent, 'Input out of range');
  assert.equal(byId.get('cutlist-wrap').children.length, 0);
  assert.equal(byId.get('svg-preview').children[0]?.getAttribute('role'), 'alert');
  marginInput.value = '0.75';
  marginInput.dispatch('input');
  assert.equal(byId.get('btn-dl-dxf').disabled, false);
  assert.equal(byId.get('svg-preview').children[0]?.tagName, 'IMG');

  // Blank stock thickness / rpm-min fails closed with INVALID SETUP
  byId.get('gcode-input').value = 'G20 G90\nS16000 M3\nG0 Z0.25\nG1 X1 F30\nM5\nM30';
  byId.get('gcode-input').dispatch('input');
  byId.get('stock-thickness').value = '';
  byId.get('btn-run-lint').dispatch('click');
  assert.match(byId.get('verdict-title').textContent, /INVALID SETUP/);
  byId.get('stock-thickness').value = '0.75';
  byId.get('rpm-min').value = '';
  byId.get('btn-run-lint').dispatch('click');
  assert.match(byId.get('verdict-title').textContent, /INVALID SETUP/);
  byId.get('rpm-min').value = '6000';
  byId.get('setup-units').value = 'inch';
  byId.get('stock-thickness').value = '1e308';
  byId.get('btn-run-lint').dispatch('click');
  assert.match(byId.get('verdict-title').textContent, /INVALID SETUP/);
  assert.equal(byId.get('verdict-sub').textContent, 'Stock thickness exceeds finite numeric range.');
  byId.get('stock-thickness').value = '0.75';
  byId.get('safe-z').value = '1e308';
  byId.get('btn-run-lint').dispatch('click');
  assert.equal(byId.get('verdict-sub').textContent, 'Safe Z clearance exceeds finite numeric range.');
  byId.get('safe-z').value = '0.25';

  // Individually finite mm values whose sum overflows are rejected before linting
  byId.get('setup-units').value = 'mm';
  byId.get('stock-thickness').value = '1e308';
  byId.get('spoilboard-allow').value = '1e308';
  byId.get('btn-run-lint').dispatch('click');
  assert.match(byId.get('verdict-title').textContent, /INVALID SETUP/);
  assert.equal(byId.get('verdict-sub').textContent, 'Combined stock and clearance values exceed finite numeric range.');
  byId.get('spoilboard-allow').value = '0.5';
  byId.get('safe-z').value = '1e308';
  byId.get('btn-run-lint').dispatch('click');
  assert.equal(byId.get('verdict-sub').textContent, 'Combined stock and clearance values exceed finite numeric range.');
  byId.get('safe-z').value = '0.25';
  byId.get('spoilboard-allow').value = '0.02';
  byId.get('stock-thickness').value = '0.75';
  byId.get('setup-units').value = 'inch';

  // >10 MB upload clears source and stays rejected on Run
  byId.get('btn-sample-clean').dispatch('click');
  assert.match(byId.get('verdict-title').textContent, /PASS/);
  const readersBefore = readers.length;
  fileInput.files = [{ name: 'HUGE.nc', size: 11 * 1024 * 1024 }];
  fileInput.dispatch('change');
  assert.equal(readers.length, readersBefore);
  assert.equal(byId.get('gcode-input').value, '');
  assert.match(byId.get('verdict-title').textContent, /FILE TOO LARGE/);
  byId.get('btn-run-lint').dispatch('click');
  assert.match(byId.get('verdict-title').textContent, /FILE TOO LARGE/);
  assert.equal(byId.get('stat-moves').textContent, '0');

  // el() ignores non-function on* attributes
  const { el } = await import('../site/js/dom.js');
  const safeDiv = el('div', { onclick: 'alert(1)', className: 'ok' });
  assert.equal(safeDiv.getAttribute('onclick'), null);
});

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

test('property: app state machine preserves verdict/textarea/file-meta/abort invariants across 120 seeded UI transitions', async () => {
  const { byId, readers } = installFakeDom();
  await import(`../site/js/app.js?prop=${Date.now()}`);

  const rand = mulberry32(1010);
  const validGcode = 'G20 G90\nS16000 M3\nG0 Z0.25\nG1 X2 F60\nM5\nM30';
  const badGcode = 'G20 G90\nG0 Z-2\nM30';
  let activeReader = null;
  let fileSeq = 0;

  for (let step = 0; step < 120; step++) {
    const action = Math.floor(rand() * 10);
    const prevActive = activeReader;

    if (action === 0) {
      fileSeq++;
      byId.get('gcode-file').files = [{ name: `job-${fileSeq}.nc`, size: 512 }];
      byId.get('gcode-file').dispatch('change');
      activeReader = readers[readers.length - 1];
      if (prevActive && !prevActive.settled) {
        assert.equal(prevActive.aborted, true, `step ${step}: prior reader was not aborted on new upload`);
      }
      assert.equal(byId.get('gcode-input').value, '');
      assert.match(byId.get('verdict-title').textContent, /Loading File/);
      assert.equal(byId.get('stat-moves').textContent, '0');
    } else if (action === 1) {
      const countBefore = readers.length;
      byId.get('gcode-file').files = [{ name: `huge-${step}.nc`, size: 12 * 1024 * 1024 }];
      byId.get('gcode-file').dispatch('change');
      assert.equal(readers.length, countBefore);
      if (prevActive && !prevActive.settled) assert.equal(prevActive.aborted, true);
      activeReader = null;
      assert.equal(byId.get('gcode-input').value, '');
      assert.match(byId.get('verdict-title').textContent, /FILE TOO LARGE/);
      byId.get('btn-run-lint').dispatch('click');
      assert.match(byId.get('verdict-title').textContent, /FILE TOO LARGE/);
    } else if (action === 2 && readers.length > 0) {
      const r = readers[Math.floor(rand() * readers.length)];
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
    } else if (action === 3 && readers.length > 0) {
      const r = readers[Math.floor(rand() * readers.length)];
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
      byId.get('gcode-input').value = rand() < 0.3 ? '' : badGcode;
      byId.get('gcode-input').dispatch('input');
      if (prevActive && !prevActive.settled) assert.equal(prevActive.aborted, true);
      activeReader = null;
      assert.ok(!byId.get('verdict-title').textContent.includes('PASS'));
      assert.equal(byId.get('stat-moves').textContent, '0');
    } else if (action === 5) {
      byId.get('btn-clear-gcode').dispatch('click');
      if (prevActive && !prevActive.settled) assert.equal(prevActive.aborted, true);
      activeReader = null;
      assert.equal(byId.get('gcode-input').value, '');
      assert.equal(byId.get('file-meta').textContent, 'No file loaded');
      assert.equal(byId.get('verdict-title').textContent, 'Ready to Check');
    } else if (action === 6) {
      byId.get('btn-sample-clean').dispatch('click');
      if (prevActive && !prevActive.settled) assert.equal(prevActive.aborted, true);
      activeReader = null;
      assert.match(byId.get('verdict-title').textContent, /PASS/);
    } else if (action === 7) {
      byId.get('btn-sample-horror').dispatch('click');
      if (prevActive && !prevActive.settled) assert.equal(prevActive.aborted, true);
      activeReader = null;
      assert.match(byId.get('verdict-title').textContent, /STOP/);
    } else if (action === 8) {
      const hadBlocked = /Loading File|FILE TOO LARGE|FILE READ FAILED/.test(byId.get('verdict-title').textContent);
      const hasText = Boolean(byId.get('gcode-input').value.trim());
      byId.get('stock-thickness').value = rand() < 0.5 ? '' : '-1';
      byId.get('btn-run-lint').dispatch('click');
      if (!hadBlocked && hasText) {
        assert.match(byId.get('verdict-title').textContent, /INVALID SETUP/);
      }
      byId.get('stock-thickness').value = '0.75';
    } else {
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

    if (byId.get('verdict-title').textContent.includes('PASS')) {
      assert.ok(byId.get('gcode-input').value.trim().length > 0, `step ${step}: PASS with empty textarea`);
      assert.ok(Number(byId.get('stat-moves').textContent) > 0, `step ${step}: PASS with 0 moves`);
    }
  }
});
