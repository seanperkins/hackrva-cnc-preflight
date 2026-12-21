function assertFinite(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`Invalid DXF/SVG coordinate for ${label}: ${value}`);
  }
  return value;
}

function fmtNum(value, units = 'mm') {
  const n = assertFinite(value, 'number');
  const decimals = units === 'inch' ? 4 : 3;
  const fixed = n.toFixed(decimals);
  return Number(fixed) === 0 ? (0).toFixed(decimals) : fixed;
}

export const LAYER_COLORS = Object.freeze({
  CUT_OUTSIDE: { aci: 4, hex: '#0ea5e9', label: 'Outside Cut' },
  CUT_INSIDE: { aci: 30, hex: '#f97316', label: 'Inside Cut' },
  POCKET: { aci: 6, hex: '#a855f7', label: 'Pocket' },
  DRILL: { aci: 3, hex: '#10b981', label: 'Drill / Holes' },
  ANNOTATE: { aci: 7, hex: '#64748b', label: 'Reference' },
});

function layerMeta(name, customLayers = []) {
  const found = customLayers.find((l) => l.name === name);
  if (found) return found;
  const preset = LAYER_COLORS[name] ?? { aci: 7, hex: '#38bdf8', label: name };
  return { name, ...preset };
}

function computeDrawingBounds(drawing) {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;

  const expand = (x, y) => {
    assertFinite(x, 'x');
    assertFinite(y, 'y');
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  };

  for (const ent of drawing.entities) {
    if (ent.type === 'line') {
      expand(ent.x1, ent.y1);
      expand(ent.x2, ent.y2);
    } else if (ent.type === 'circle') {
      const r = assertFinite(ent.r, 'circle radius');
      expand(ent.cx - r, ent.cy - r);
      expand(ent.cx + r, ent.cy + r);
    } else if (ent.type === 'polyline') {
      for (const [x, y] of ent.points) {
        expand(x, y);
      }
    }
  }

  if (!Number.isFinite(minX)) {
    return { minX: 0, maxX: drawing.width || 10, minY: 0, maxY: drawing.height || 10 };
  }
  return { minX, maxX, minY, maxY };
}

export function toDxfR12(drawing) {
  const units = drawing.units === 'inch' ? 'inch' : 'mm';
  const insUnits = units === 'inch' ? 1 : 4;
  const bounds = computeDrawingBounds(drawing);
  const usedLayerNames = Array.from(new Set(drawing.entities.map((e) => e.layer || 'CUT_OUTSIDE')));
  const layers = usedLayerNames.map((name) => layerMeta(name, drawing.layers));

  const lines = [];
  const push = (code, value) => {
    lines.push(String(code), String(value));
  };

  // HEADER
  push(0, 'SECTION');
  push(2, 'HEADER');
  push(9, '$ACADVER');
  push(1, 'AC1009');
  push(9, '$INSUNITS');
  push(70, insUnits);
  push(9, '$EXTMIN');
  push(10, fmtNum(bounds.minX, units));
  push(20, fmtNum(bounds.minY, units));
  push(30, fmtNum(0, units));
  push(9, '$EXTMAX');
  push(10, fmtNum(bounds.maxX, units));
  push(20, fmtNum(bounds.maxY, units));
  push(30, fmtNum(0, units));
  push(0, 'ENDSEC');

  // TABLES
  push(0, 'SECTION');
  push(2, 'TABLES');

  push(0, 'TABLE');
  push(2, 'LTYPE');
  push(70, 1);
  push(0, 'LTYPE');
  push(2, 'CONTINUOUS');
  push(70, 0);
  push(3, 'Solid line');
  push(72, 65);
  push(73, 0);
  push(40, '0.0');
  push(0, 'ENDTAB');

  push(0, 'TABLE');
  push(2, 'LAYER');
  push(70, layers.length + 1);
  push(0, 'LAYER');
  push(2, '0');
  push(70, 0);
  push(62, 7);
  push(6, 'CONTINUOUS');
  for (const layer of layers) {
    push(0, 'LAYER');
    push(2, layer.name);
    push(70, 0);
    push(62, layer.aci ?? 7);
    push(6, 'CONTINUOUS');
  }
  push(0, 'ENDTAB');
  push(0, 'ENDSEC');

  // ENTITIES
  push(0, 'SECTION');
  push(2, 'ENTITIES');

  for (const ent of drawing.entities) {
    const layer = ent.layer || 'CUT_OUTSIDE';
    if (ent.type === 'line') {
      push(0, 'LINE');
      push(8, layer);
      push(10, fmtNum(ent.x1, units));
      push(20, fmtNum(ent.y1, units));
      push(30, fmtNum(0, units));
      push(11, fmtNum(ent.x2, units));
      push(21, fmtNum(ent.y2, units));
      push(31, fmtNum(0, units));
    } else if (ent.type === 'circle') {
      const r = assertFinite(ent.r, 'circle radius');
      if (r <= 0) throw new Error(`Circle radius must be positive, got ${r}`);
      push(0, 'CIRCLE');
      push(8, layer);
      push(10, fmtNum(ent.cx, units));
      push(20, fmtNum(ent.cy, units));
      push(30, fmtNum(0, units));
      push(40, fmtNum(r, units));
    } else if (ent.type === 'polyline') {
      if (!Array.isArray(ent.points) || ent.points.length < 2) continue;
      push(0, 'POLYLINE');
      push(8, layer);
      push(66, 1);
      push(10, fmtNum(0, units));
      push(20, fmtNum(0, units));
      push(30, fmtNum(0, units));
      push(70, ent.closed ? 1 : 0);
      for (const [x, y] of ent.points) {
        push(0, 'VERTEX');
        push(8, layer);
        push(10, fmtNum(x, units));
        push(20, fmtNum(y, units));
        push(30, fmtNum(0, units));
      }
      push(0, 'SEQEND');
      push(8, layer);
    }
  }

  push(0, 'ENDSEC');
  push(0, 'EOF');
  return `${lines.join('\r\n')}\r\n`;
}

export function toSvg(drawing, options = {}) {
  const units = drawing.units === 'inch' ? 'inch' : 'mm';
  const unitSuffix = units === 'inch' ? 'in' : 'mm';
  const bounds = computeDrawingBounds(drawing);
  const pad = options.padding ?? (units === 'inch' ? 0.4 : 10);
  const vbX = bounds.minX - pad;
  const vbY = bounds.minY - pad;
  const vbW = Math.max(1e-3, bounds.maxX - bounds.minX + pad * 2);
  const vbH = Math.max(1e-3, bounds.maxY - bounds.minY + pad * 2);
  const strokeWidth = Math.max(vbW, vbH) * 0.0032;

  const out = [];
  out.push(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${fmtNum(vbW, units)}${unitSuffix}" height="${fmtNum(vbH, units)}${unitSuffix}" viewBox="${fmtNum(vbX, units)} ${fmtNum(vbY, units)} ${fmtNum(vbW, units)} ${fmtNum(vbH, units)}" role="img" aria-label="${escapeXml(drawing.title || 'CNC template')}">`,
  );
  // Flip Y so CAD coordinates (origin bottom-left, Y-up) display right-side up.
  const flipCenter = bounds.minY + bounds.maxY;
  out.push(`<g transform="translate(0, ${fmtNum(flipCenter, units)}) scale(1, -1)" fill="none" stroke-linecap="round" stroke-linejoin="round">`);

  for (const ent of drawing.entities) {
    const meta = layerMeta(ent.layer || 'CUT_OUTSIDE', drawing.layers);
    const sw = fmtNum(strokeWidth, units);
    if (ent.type === 'line') {
      out.push(
        `  <line x1="${fmtNum(ent.x1, units)}" y1="${fmtNum(ent.y1, units)}" x2="${fmtNum(ent.x2, units)}" y2="${fmtNum(ent.y2, units)}" stroke="${meta.hex}" stroke-width="${sw}" data-layer="${escapeXml(meta.name)}" />`,
      );
    } else if (ent.type === 'circle') {
      out.push(
        `  <circle cx="${fmtNum(ent.cx, units)}" cy="${fmtNum(ent.cy, units)}" r="${fmtNum(ent.r, units)}" stroke="${meta.hex}" stroke-width="${sw}" data-layer="${escapeXml(meta.name)}" />`,
      );
    } else if (ent.type === 'polyline') {
      if (!ent.points || ent.points.length < 2) continue;
      const pts = ent.points.map(([x, y]) => `${fmtNum(x, units)},${fmtNum(y, units)}`).join(' ');
      const tag = ent.closed ? 'polygon' : 'polyline';
      out.push(
        `  <${tag} points="${pts}" stroke="${meta.hex}" stroke-width="${sw}" data-layer="${escapeXml(meta.name)}" />`,
      );
    }
  }

  out.push('</g>');
  out.push('</svg>');
  return `${out.join('\n')}\n`;
}

export function formatCutList(drawing) {
  const rows = drawing.cutList ?? [];
  const unitSuffix = drawing.units === 'inch' ? 'in' : 'mm';
  const lines = [
    `${drawing.title}`,
    `Units: ${unitSuffix} | Entities: ${drawing.entities.length}`,
    '',
  ];
  for (const row of rows) {
    lines.push(`- ${row.qty}× ${row.item} (${row.dims}) [${row.layer}]${row.notes ? ` — ${row.notes}` : ''}`);
  }
  return lines.join('\n');
}

function escapeXml(str) {
  return String(str)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}
