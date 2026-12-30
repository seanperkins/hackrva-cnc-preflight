import { clear, el, triggerDownload } from './dom.js';
import { formatLength, fromMm, getMachineList, resolveMachine, toMm } from './linter/machines.js';
import { SAMPLES } from './linter/samples.js';
import { validateGcode } from './linter/validator.js';
import { ToolpathViewer } from './linter/viewer.js';
import { formatCutList, toDxfR12, toSvg } from './parametric/dxf.js';
import { getTemplate, TEMPLATES } from './parametric/templates.js';

const MAX_GCODE_FILE_BYTES = 10 * 1024 * 1024;
const $ = (id) => document.getElementById(id);

const state = {
  inputSeq: 0,
  activeReader: null,
  sourceBlocked: null,
  templateId: TEMPLATES[0].id,
  templateUnits: 'inch',
  templateValues: {},
  currentDrawing: null,
};

let viewer = null;

function initTheme() {
  const saved = localStorage.getItem('hackrva-cnc-theme');
  if (saved === 'light' || saved === 'dark') {
    document.documentElement.dataset.theme = saved;
  }
  const btn = $('btn-theme');
  const syncLabel = () => {
    btn.textContent = document.documentElement.dataset.theme === 'light' ? 'Dark Mode' : 'Light Mode';
  };
  syncLabel();
  btn.addEventListener('click', () => {
    const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
    document.documentElement.dataset.theme = next;
    localStorage.setItem('hackrva-cnc-theme', next);
    syncLabel();
    viewer?.render();
  });
}

function initTabs() {
  const tabs = [$('tab-linter'), $('tab-templates')];
  const panels = [$('panel-linter'), $('panel-templates')];

  function activate(idx) {
    tabs.forEach((t, i) => {
      const active = i === idx;
      t.classList.toggle('is-active', active);
      t.setAttribute('aria-selected', String(active));
      t.tabIndex = active ? 0 : -1;
      panels[i].hidden = !active;
    });
    if (idx === 0) viewer?.resize();
  }

  tabs.forEach((tab, idx) => {
    tab.addEventListener('click', () => activate(idx));
    tab.addEventListener('keydown', (e) => {
      if (e.key === 'ArrowRight' || e.key === 'ArrowLeft') {
        e.preventDefault();
        const next = (idx + 1) % tabs.length;
        activate(next);
        tabs[next].focus();
      }
    });
  });
}

function initGadgetsDrawer() {
  const drawer = $('gadgets-drawer');
  const toggle = $('btn-gadgets');
  const close = $('btn-gadgets-close');

  const setOpen = (open) => {
    drawer.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
  };

  toggle.addEventListener('click', () => setOpen(drawer.hidden));
  close.addEventListener('click', () => setOpen(false));
}

function syncMachineDefaults(machineId, variant = undefined) {
  const machine = resolveMachine(machineId, { variant });
  const units = machine.defaultUnits;
  $('setup-units').value = units;
  $('variant-wrap').hidden = !machine.variants;
  if (machine.variants && variant) {
    $('variant-select').value = variant;
  }
  $('stock-thickness').value = units === 'inch' ? '0.75' : '18';
  $('safe-z').value = fromMm(machine.defaultSafeZMm, units).toFixed(units === 'inch' ? 2 : 1);
  $('spoilboard-allow').value = fromMm(machine.defaultSpoilboardAllowanceMm, units).toFixed(units === 'inch' ? 3 : 2);
  $('max-plunge').value = Math.round(fromMm(machine.maxPlungeMmMin, units));
  $('rpm-min').value = machine.rpmMin;
  $('rpm-max').value = machine.rpmMax;
}

function parsePositiveInput(id, label, { allowZero = false } = {}) {
  const raw = String($(id).value ?? '').trim();
  if (!raw) throw new Error(`${label} cannot be blank.`);
  const n = Number(raw);
  if (!Number.isFinite(n) || (allowZero ? n < 0 : n <= 0)) {
    throw new Error(`${label} must be a ${allowZero ? 'non-negative' : 'positive'} number.`);
  }
  return n;
}

function toFiniteMm(value, units, label) {
  const mm = toMm(value, units);
  if (!Number.isFinite(mm)) {
    throw new Error(`${label} exceeds finite numeric range.`);
  }
  return mm;
}

function readLintOptions() {
  const units = $('setup-units').value === 'inch' ? 'inch' : 'mm';
  const machineId = $('machine-select').value;
  const variant = $('variant-select').value;
  const thickness = parsePositiveInput('stock-thickness', 'Stock thickness');
  const safeZ = parsePositiveInput('safe-z', 'Safe Z clearance', { allowZero: true });
  const spoilboardAllow = parsePositiveInput('spoilboard-allow', 'Spoilboard allowance', { allowZero: true });
  const maxPlunge = parsePositiveInput('max-plunge', 'Max plunge rate');
  const rpmMin = parsePositiveInput('rpm-min', 'RPM min', { allowZero: true });
  const rpmMax = parsePositiveInput('rpm-max', 'RPM max');
  if (rpmMin > rpmMax) {
    throw new Error('RPM min cannot exceed RPM max.');
  }

  const thicknessMm = toFiniteMm(thickness, units, 'Stock thickness');
  const safeZMm = toFiniteMm(safeZ, units, 'Safe Z clearance');
  const spoilboardAllowanceMm = toFiniteMm(spoilboardAllow, units, 'Spoilboard allowance');
  const maxPlungeMmMin = toFiniteMm(maxPlunge, units, 'Max plunge rate');
  if (!Number.isFinite(thicknessMm + spoilboardAllowanceMm) || !Number.isFinite(thicknessMm + safeZMm)) {
    throw new Error('Combined stock and clearance values exceed finite numeric range.');
  }

  return {
    machineId,
    defaultUnits: units,
    zZero: $('z-zero').value === 'spoilboard' ? 'spoilboard' : 'top',
    thicknessMm,
    safeZMm,
    spoilboardAllowanceMm,
    machineOverrides: {
      variant,
      maxPlungeMmMin,
      rpmMin,
      rpmMax,
    },
  };
}

function resetStatsAndIssues() {
  clear($('issues-list'));
  $('stat-errors').textContent = '0';
  $('stat-warnings').textContent = '0';
  $('stat-moves').textContent = '0';
  $('stat-time').textContent = '—';
  $('stat-cut').textContent = '—';
  $('stat-z').textContent = '—';
}

function invalidateLintResult(title, sub, verdictClass = 'verdict verdict-idle') {
  viewer?.setResult(null);
  $('verdict-banner').className = verdictClass;
  $('verdict-title').textContent = title;
  $('verdict-sub').textContent = sub;
  resetStatsAndIssues();
}

function runLint() {
  if (state.sourceBlocked) {
    invalidateLintResult(
      state.sourceBlocked.title,
      state.sourceBlocked.sub,
      state.sourceBlocked.verdictClass,
    );
    return;
  }
  const source = $('gcode-input').value;
  if (!source.trim()) {
    invalidateLintResult(
      'Ready to Check',
      'Paste G-code, open a file, or load a sample to run safety checks.',
    );
    return;
  }

  let options;
  try {
    options = readLintOptions();
  } catch (err) {
    invalidateLintResult(
      'INVALID SETUP — Check Machine & Stock Values',
      err instanceof Error ? err.message : String(err),
      'verdict verdict-fail',
    );
    return;
  }

  const result = validateGcode(source, options);
  viewer?.setResult(result);
  renderLintResult(result);
}

function renderLintResult(result) {
  const { summary, parsed, issues, machine, units } = result;
  const banner = $('verdict-banner');
  const title = $('verdict-title');
  const sub = $('verdict-sub');

  if (summary.noMotion && summary.errors === 1) {
    banner.className = 'verdict verdict-fail';
    title.textContent = 'NO MOVES — Nothing to Cut';
    sub.textContent = 'Input contains no G0/G1/G2/G3 motion commands (comments or % only).';
  } else if (summary.errors > 0) {
    banner.className = 'verdict verdict-fail';
    title.textContent = `STOP — ${summary.errors} Error${summary.errors === 1 ? '' : 's'} Found`;
    sub.textContent = `${summary.warnings} warning${summary.warnings === 1 ? '' : 's'} on ${machine.shortName}. Do not run until errors are resolved.`;
  } else if (summary.warnings > 0) {
    banner.className = 'verdict verdict-warn';
    title.textContent = `REVIEW — 0 Errors, ${summary.warnings} Warning${summary.warnings === 1 ? '' : 's'}`;
    sub.textContent = `Passed critical checks for ${machine.shortName}; review warnings before cutting.`;
  } else {
    banner.className = 'verdict verdict-pass';
    title.textContent = 'PASS — Ready for Dry Run / Air Cut';
    sub.textContent = `0 errors and 0 warnings for ${machine.shortName}. Verify Z-zero and workholding at the machine.`;
  }

  $('stat-errors').textContent = String(summary.errors);
  $('stat-warnings').textContent = String(summary.warnings);
  $('stat-moves').textContent = String(parsed.moves.length);
  $('stat-time').textContent = formatDuration(parsed.estimatedMinutes);
  $('stat-cut').textContent = formatLength(parsed.cutDistanceMm, units, 1);
  $('stat-z').textContent = parsed.bounds
    ? `${formatLength(parsed.bounds.minZ, units, 2)} → ${formatLength(parsed.bounds.maxZ, units, 2)}`
    : '—';

  const list = $('issues-list');
  clear(list);

  if (issues.length === 0) {
    list.appendChild(el('li', { className: 'issue-empty', textContent: 'All HackRVA pre-flight checks passed with zero issues.' }));
    return;
  }

  issues.forEach((issue, idx) => {
    const btn = el(
      'button',
      {
        type: 'button',
        className: `issue-btn sev-${issue.severity}`,
        onClick: () => {
          Array.from(list.querySelectorAll('.issue-btn')).forEach((b, bi) => {
            b.classList.toggle('is-selected', bi === idx);
          });
          viewer?.highlightIssue(issue);
        },
      },
      el(
        'div',
        { className: 'issue-top' },
        el('span', { className: `badge badge-${issue.severity}`, textContent: issue.severity }),
        el('span', { textContent: issue.id }),
        el('span', { className: 'muted', textContent: `Line ${issue.line}` }),
      ),
      el('div', { className: 'issue-msg', textContent: issue.message }),
      el('div', { className: 'issue-fix', textContent: `Fix: ${issue.fix}` }),
    );
    list.appendChild(el('li', null, btn));
  });
}

function formatDuration(minutes) {
  if (!Number.isFinite(minutes) || minutes <= 0) return '—';
  const totalSec = Math.round(minutes * 60);
  const m = Math.floor(totalSec / 60);
  const s = totalSec % 60;
  return m > 0 ? `${m}m ${String(s).padStart(2, '0')}s` : `${s}s`;
}

function bumpInputSeq() {
  state.inputSeq += 1;
  state.sourceBlocked = null;
  if (state.activeReader) {
    const prev = state.activeReader;
    state.activeReader = null;
    prev.abort?.();
  }
  return state.inputSeq;
}

function loadSample(sample) {
  bumpInputSeq();
  $('machine-select').value = sample.machineId;
  syncMachineDefaults(sample.machineId);
  $('z-zero').value = sample.zZero;
  $('setup-units').value = sample.thicknessUnits;
  $('stock-thickness').value = String(sample.thickness);
  $('safe-z').value = String(sample.safeZ);
  $('gcode-input').value = sample.gcode;
  $('file-meta').textContent = `Sample: ${sample.label}`;
  runLint();
}

function initLinter() {
  const select = $('machine-select');
  for (const m of getMachineList()) {
    select.appendChild(el('option', { value: m.id, textContent: m.name }));
  }
  syncMachineDefaults('avid-pro6096');

  viewer = new ToolpathViewer($('toolpath-canvas'));

  select.addEventListener('change', () => {
    syncMachineDefaults(select.value, $('variant-select').value);
    runLint();
  });
  $('variant-select').addEventListener('change', () => {
    syncMachineDefaults(select.value, $('variant-select').value);
    runLint();
  });

  ['z-zero', 'setup-units', 'stock-thickness', 'safe-z', 'spoilboard-allow', 'max-plunge', 'rpm-min', 'rpm-max']
    .forEach((id) => {
      $(id).addEventListener('change', () => {
        if ($('gcode-input').value.trim()) runLint();
      });
    });

  $('btn-run-lint').addEventListener('click', runLint);
  $('btn-clear-gcode').addEventListener('click', () => {
    bumpInputSeq();
    $('gcode-input').value = '';
    $('file-meta').textContent = 'No file loaded';
    runLint();
  });
  $('btn-sample-clean').addEventListener('click', () => loadSample(SAMPLES.cleanAvid));
  $('btn-sample-horror').addEventListener('click', () => loadSample(SAMPLES.horrorShow));

  $('btn-zoom-in').addEventListener('click', () => viewer.zoomBy(1.25));
  $('btn-zoom-out').addEventListener('click', () => viewer.zoomBy(0.8));
  $('btn-zoom-fit').addEventListener('click', () => viewer.fitView());

  const loadFile = (file) => {
    if (!file) return;
    if (typeof file.size === 'number' && file.size > MAX_GCODE_FILE_BYTES) {
      bumpInputSeq();
      const blocked = {
        title: 'FILE TOO LARGE — Upload Rejected',
        sub: `G-code file "${file.name}" exceeds the 10 MB browser safety limit.`,
        verdictClass: 'verdict verdict-fail',
      };
      state.sourceBlocked = blocked;
      $('gcode-input').value = '';
      $('file-meta').textContent = `Rejected ${file.name} (${Math.round(file.size / 1024)} KB)`;
      invalidateLintResult(blocked.title, blocked.sub, blocked.verdictClass);
      return;
    }
    const token = bumpInputSeq();
    const reader = new FileReader();
    state.activeReader = reader;
    const pending = {
      title: 'Loading File…',
      sub: `Reading "${file.name}" locally in your browser.`,
      verdictClass: 'verdict verdict-idle',
    };
    state.sourceBlocked = pending;
    $('gcode-input').value = '';
    $('file-meta').textContent = `Loading ${file.name}…`;
    invalidateLintResult(pending.title, pending.sub, pending.verdictClass);
    reader.onload = () => {
      if (token !== state.inputSeq) return;
      state.activeReader = null;
      state.sourceBlocked = null;
      $('gcode-input').value = String(reader.result ?? '');
      $('file-meta').textContent = `${file.name} (${Math.round(file.size / 1024)} KB)`;
      runLint();
    };
    reader.onerror = () => {
      if (token !== state.inputSeq) return;
      state.activeReader = null;
      const failed = {
        title: 'FILE READ FAILED — Could Not Open File',
        sub: `Unable to read "${file.name}". Check file permissions and try again.`,
        verdictClass: 'verdict verdict-fail',
      };
      state.sourceBlocked = failed;
      $('gcode-input').value = '';
      $('file-meta').textContent = `Failed to read ${file.name}`;
      invalidateLintResult(failed.title, failed.sub, failed.verdictClass);
    };
    reader.readAsText(file);
  };

  $('gcode-file').addEventListener('change', (e) => loadFile(e.target.files?.[0]));

  const textarea = $('gcode-input');
  textarea.addEventListener('input', () => {
    bumpInputSeq();
    if (!textarea.value.trim()) {
      $('file-meta').textContent = 'No file loaded';
      invalidateLintResult(
        'Ready to Check',
        'Paste G-code, open a file, or load a sample to run safety checks.',
      );
      return;
    }
    $('file-meta').textContent = 'Edited (not yet checked)';
    invalidateLintResult(
      'Changes Not Checked',
      'Click "Run Pre-Flight Check" to validate the updated G-code.',
    );
  });
  const dropWrap = textarea.closest('.gcode-field');
  textarea.addEventListener('dragover', (e) => {
    e.preventDefault();
    dropWrap.classList.add('is-dragover');
  });
  textarea.addEventListener('dragleave', () => dropWrap.classList.remove('is-dragover'));
  textarea.addEventListener('drop', (e) => {
    e.preventDefault();
    dropWrap.classList.remove('is-dragover');
    loadFile(e.dataTransfer?.files?.[0]);
  });

  // Load the clean sample on arrival so the shop PC sees something immediately useful.
  loadSample(SAMPLES.cleanAvid);
}

function seedTemplateDefaults(template, units) {
  const vals = {};
  for (const p of template.params) {
    vals[p.key] = units === 'inch' ? p.defaultIn : p.defaultMm;
  }
  state.templateValues = vals;
}

function renderTemplateControls() {
  const picker = $('template-picker');
  clear(picker);
  for (const t of TEMPLATES) {
    picker.appendChild(
      el('button', {
        type: 'button',
        className: `tpl-chip${t.id === state.templateId ? ' is-active' : ''}`,
        textContent: t.name,
        onClick: () => {
          state.templateId = t.id;
          seedTemplateDefaults(t, state.templateUnits);
          renderTemplateControls();
          renderTemplatePreview();
        },
      }),
    );
  }

  const tpl = getTemplate(state.templateId);
  $('tpl-title').textContent = tpl.name;
  $('tpl-desc').textContent = tpl.description;

  const grid = $('template-params');
  clear(grid);
  for (const p of tpl.params) {
    const val = state.templateValues[p.key];
    const input = el('input', {
      type: 'number',
      step: p.integer ? '1' : state.templateUnits === 'inch' ? '0.05' : '1',
      min: String(p.min ?? 0),
      max: p.max !== undefined ? String(p.max) : null,
      value: String(val),
      onInput: (e) => {
        state.templateValues[p.key] = Number(e.target.value);
        renderTemplatePreview();
      },
    });
    const unitHint = p.integer ? '' : ` (${state.templateUnits === 'inch' ? 'in' : 'mm'})`;
    grid.appendChild(el('label', { className: 'field' }, el('span', { textContent: `${p.label}${unitHint}` }), input));
  }
}

function setTemplateExportDisabled(disabled) {
  $('btn-dl-dxf').disabled = disabled;
  $('btn-dl-svg').disabled = disabled;
  $('btn-copy-cutlist').disabled = disabled;
}

function renderTemplatePreview() {
  const tpl = getTemplate(state.templateId);
  const preview = $('svg-preview');
  const cutWrap = $('cutlist-wrap');
  let drawing;
  let svg;
  try {
    drawing = tpl.generate(state.templateValues, state.templateUnits);
    if (!Number.isFinite(drawing.width) || !Number.isFinite(drawing.height)) {
      throw new Error('Generated drawing dimensions overflowed finite bounds.');
    }
    svg = toSvg(drawing);
  } catch (err) {
    state.currentDrawing = null;
    setTemplateExportDisabled(true);
    $('tpl-dims').textContent = 'Input out of range';
    clear(preview);
    preview.appendChild(
      el(
        'div',
        { className: 'tpl-error', role: 'alert' },
        el('strong', { textContent: 'Cannot generate preview' }),
        el('span', { textContent: err instanceof Error ? err.message : String(err) }),
      ),
    );
    clear(cutWrap);
    return;
  }

  state.currentDrawing = drawing;
  setTemplateExportDisabled(false);

  const suffix = state.templateUnits === 'inch' ? 'in' : 'mm';
  $('tpl-dims').textContent = `${drawing.width.toFixed(2)} × ${drawing.height.toFixed(2)} ${suffix} · ${drawing.entities.length} entities`;

  clear(preview);
  preview.appendChild(
    el('img', {
      src: `data:image/svg+xml,${encodeURIComponent(svg)}`,
      alt: drawing.title,
    }),
  );

  clear(cutWrap);
  const tbody = el('tbody');
  for (const row of drawing.cutList) {
    tbody.appendChild(
      el(
        'tr',
        null,
        el('td', { textContent: String(row.qty) }),
        el('td', { textContent: row.item }),
        el('td', { className: 'mono', textContent: row.dims }),
        el('td', { className: 'mono', textContent: row.layer }),
        el('td', { className: 'muted', textContent: row.notes || '' }),
      ),
    );
  }
  cutWrap.appendChild(
    el(
      'table',
      { className: 'cutlist-table' },
      el('thead', null, el('tr', null, el('th', { textContent: 'Qty' }), el('th', { textContent: 'Part' }), el('th', { textContent: 'Dimensions' }), el('th', { textContent: 'Layer' }), el('th', { textContent: 'Notes' }))),
      tbody,
    ),
  );
}

function initTemplates() {
  const inBtn = $('tpl-unit-in');
  const mmBtn = $('tpl-unit-mm');

  const setUnits = (units) => {
    state.templateUnits = units;
    inBtn.classList.toggle('is-active', units === 'inch');
    mmBtn.classList.toggle('is-active', units === 'mm');
    seedTemplateDefaults(getTemplate(state.templateId), units);
    renderTemplateControls();
    renderTemplatePreview();
  };

  inBtn.addEventListener('click', () => setUnits('inch'));
  mmBtn.addEventListener('click', () => setUnits('mm'));

  $('btn-dl-dxf').addEventListener('click', () => {
    if (!state.currentDrawing) return;
    triggerDownload(
      `hackrva-${state.currentDrawing.id}-${state.templateUnits}.dxf`,
      toDxfR12(state.currentDrawing),
      'application/dxf',
    );
  });

  $('btn-dl-svg').addEventListener('click', () => {
    if (!state.currentDrawing) return;
    triggerDownload(
      `hackrva-${state.currentDrawing.id}-${state.templateUnits}.svg`,
      toSvg(state.currentDrawing),
      'image/svg+xml',
    );
  });

  $('btn-copy-cutlist').addEventListener('click', async () => {
    if (!state.currentDrawing) return;
    const text = formatCutList(state.currentDrawing);
    try {
      await navigator.clipboard.writeText(text);
      const btn = $('btn-copy-cutlist');
      const prev = btn.textContent;
      btn.textContent = 'Copied!';
      setTimeout(() => { btn.textContent = prev; }, 1400);
    } catch {
      // Clipboard API may be unavailable in restricted contexts; ignore silently.
    }
  });

  setUnits('inch');
}

initTheme();
initTabs();
initGadgetsDrawer();
initLinter();
initTemplates();
