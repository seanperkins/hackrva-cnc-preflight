const SVG_NS = 'http://www.w3.org/2000/svg';
const SAFE_HEX_RE = /^#[0-9a-fA-F]{3,8}$/;

export function el(tag, attrs = null, ...children) {
  const node = document.createElement(tag);
  if (attrs) {
    for (const [key, value] of Object.entries(attrs)) {
      if (value === null || value === undefined || value === false) continue;
      if (key === 'className') {
        node.className = value;
      } else if (key === 'textContent') {
        node.textContent = String(value);
      } else if (key.startsWith('on')) {
        if (typeof value === 'function') {
          node.addEventListener(key.slice(2).toLowerCase(), value);
        }
      } else if (value === true) {
        node.setAttribute(key, '');
      } else {
        node.setAttribute(key, String(value));
      }
    }
  }
  for (const child of children.flat()) {
    if (child === null || child === undefined || child === false) continue;
    if (typeof child === 'string' || typeof child === 'number') {
      node.appendChild(document.createTextNode(String(child)));
    } else {
      node.appendChild(child);
    }
  }
  return node;
}

export function clear(node) {
  while (node.firstChild) {
    node.removeChild(node.firstChild);
  }
}

function svgEl(tag, attrs = null) {
  const node = document.createElementNS(SVG_NS, tag);
  if (attrs) {
    for (const [k, v] of Object.entries(attrs)) {
      if (v !== null && v !== undefined) node.setAttribute(k, String(v));
    }
  }
  return node;
}

export function renderDrawingSvgElement(drawing, layerColors) {
  let minX = Infinity;
  let maxX = -Infinity;
  let minY = Infinity;
  let maxY = -Infinity;
  const expand = (x, y) => {
    if (x < minX) minX = x;
    if (x > maxX) maxX = x;
    if (y < minY) minY = y;
    if (y > maxY) maxY = y;
  };
  for (const ent of drawing.entities) {
    if (ent.type === 'circle') {
      expand(ent.cx - ent.r, ent.cy - ent.r);
      expand(ent.cx + ent.r, ent.cy + ent.r);
    } else if (ent.type === 'polyline') {
      for (const [x, y] of ent.points) expand(x, y);
    }
  }
  if (!Number.isFinite(minX)) {
    minX = 0;
    minY = 0;
    maxX = drawing.width || 10;
    maxY = drawing.height || 10;
  }
  const units = drawing.units === 'inch' ? 'inch' : 'mm';
  const unitSuffix = units === 'inch' ? 'in' : 'mm';
  const pad = units === 'inch' ? 0.4 : 10;
  const vbX = minX - pad;
  const vbY = minY - pad;
  const vbW = Math.max(1e-3, maxX - minX + pad * 2);
  const vbH = Math.max(1e-3, maxY - minY + pad * 2);
  const sw = Math.max(vbW, vbH) * 0.0032;

  const root = svgEl('svg', {
    xmlns: SVG_NS,
    width: `${vbW.toFixed(3)}${unitSuffix}`,
    height: `${vbH.toFixed(3)}${unitSuffix}`,
    viewBox: `${vbX.toFixed(3)} ${vbY.toFixed(3)} ${vbW.toFixed(3)} ${vbH.toFixed(3)}`,
    role: 'img',
    'aria-label': String(drawing.title || 'CNC template'),
  });
  const group = svgEl('g', {
    transform: `translate(0, ${(minY + maxY).toFixed(3)}) scale(1, -1)`,
    fill: 'none',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
  });

  for (const ent of drawing.entities) {
    const rawHex = layerColors[ent.layer]?.hex ?? '#38bdf8';
    const stroke = SAFE_HEX_RE.test(rawHex) ? rawHex : '#38bdf8';
    if (ent.type === 'circle') {
      group.appendChild(svgEl('circle', {
        cx: ent.cx,
        cy: ent.cy,
        r: ent.r,
        stroke,
        'stroke-width': sw,
      }));
    } else if (ent.type === 'polyline' && Array.isArray(ent.points) && ent.points.length >= 2) {
      group.appendChild(svgEl(ent.closed ? 'polygon' : 'polyline', {
        points: ent.points.map(([x, y]) => `${x},${y}`).join(' '),
        stroke,
        'stroke-width': sw,
      }));
    }
  }
  root.appendChild(group);
  return root;
}

export function triggerDownload(filename, content, mimeType) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const link = el('a', { href: url, download: filename });
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
