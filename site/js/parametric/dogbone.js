export function polygonSignedArea(points) {
  let area = 0;
  for (let i = 0; i < points.length; i++) {
    const [x1, y1] = points[i];
    const [x2, y2] = points[(i + 1) % points.length];
    area += x1 * y2 - x2 * y1;
  }
  return area / 2;
}

function normalize(dx, dy) {
  const len = Math.hypot(dx, dy);
  if (len < 1e-12) return [0, 0];
  return [dx / len, dy / len];
}

export function computeDogboneCorner(prev, curr, next, bitDiameter, orientation = 1) {
  const r = bitDiameter / 2;
  if (!(r > 0)) return null;

  const [dInX, dInY] = normalize(curr[0] - prev[0], curr[1] - prev[1]);
  const [dOutX, dOutY] = normalize(next[0] - curr[0], next[1] - curr[1]);
  const lenIn = Math.hypot(curr[0] - prev[0], curr[1] - prev[1]);
  const lenOut = Math.hypot(next[0] - curr[0], next[1] - curr[1]);
  if (lenIn < 1e-6 || lenOut < 1e-6) return null;

  const cross = dInX * dOutY - dInY * dOutX;
  const isConcave = orientation > 0 ? cross < -1e-4 : cross > 1e-4;
  if (!isConcave) return null;

  const dot = Math.max(-1, Math.min(1, dInX * dOutX + dInY * dOutY));
  if (dot < -0.5 || dot > 0.85) return null;

  const [uSolidX, uSolidY] = normalize(dInX - dOutX, dInY - dOutY);
  const center = [curr[0] - r * uSolidX, curr[1] - r * uSolidY];

  const cosHalf = Math.max(0.2, Math.min(0.95, Math.abs(dInX * uSolidX + dInY * uSolidY)));
  const idealSetback = 2 * r * cosHalf;
  const maxSetback = Math.min(lenIn, lenOut) * 0.48;
  const setback = Math.min(idealSetback, maxSetback);

  const entry = [curr[0] - dInX * setback, curr[1] - dInY * setback];
  const exit = [curr[0] + dOutX * setback, curr[1] + dOutY * setback];

  const arcSteps = 10;
  const arcPoints = [];
  if (Math.abs(setback - idealSetback) < 1e-6) {
    const aStart = Math.atan2(entry[1] - center[1], entry[0] - center[0]);
    const aEnd = Math.atan2(exit[1] - center[1], exit[0] - center[0]);
    let sweep = aEnd - aStart;
    // Choose the sweep direction whose midpoint lies on the into-solid side through `curr`.
    const midAngle = aStart + sweep / 2;
    if (Math.cos(midAngle) * uSolidX + Math.sin(midAngle) * uSolidY < 0) {
      sweep += sweep >= 0 ? -Math.PI * 2 : Math.PI * 2;
    }
    for (let i = 0; i <= arcSteps; i++) {
      const a = aStart + (sweep * i) / arcSteps;
      arcPoints.push([center[0] + r * Math.cos(a), center[1] + r * Math.sin(a)]);
    }
  } else {
    const midChordX = (entry[0] + exit[0]) / 2;
    const midChordY = (entry[1] + exit[1]) / 2;
    const distToCorner = (curr[0] - midChordX) * uSolidX + (curr[1] - midChordY) * uSolidY;
    for (let i = 0; i <= arcSteps; i++) {
      const t = i / arcSteps;
      const push = Math.sin(Math.PI * t) * Math.max(0, distToCorner);
      arcPoints.push([
        entry[0] * (1 - t) + exit[0] * t + uSolidX * push,
        entry[1] * (1 - t) + exit[1] * t + uSolidY * push,
      ]);
    }
  }

  return { corner: curr, center, entry, exit, uSolid: [uSolidX, uSolidY], arcPoints };
}

export function applyDogbones(points, bitDiameter) {
  if (!Array.isArray(points) || points.length < 4 || !(bitDiameter > 0)) {
    return { points: points ? points.map((p) => [p[0], p[1]]) : [], reliefs: [] };
  }

  const orientation = polygonSignedArea(points) >= 0 ? 1 : -1;
  const out = [];
  const reliefs = [];
  const n = points.length;

  for (let i = 0; i < n; i++) {
    const prev = points[(i - 1 + n) % n];
    const curr = points[i];
    const next = points[(i + 1) % n];
    const relief = computeDogboneCorner(prev, curr, next, bitDiameter, orientation);
    if (relief) {
      reliefs.push({ index: i, ...relief });
      for (const pt of relief.arcPoints) out.push(pt);
    } else {
      out.push([curr[0], curr[1]]);
    }
  }

  return { points: out, reliefs };
}

export function roundedRectPoints(x, y, w, h, radius, segmentsPerCorner = 8) {
  const r = Math.max(0, Math.min(radius, w / 2, h / 2));
  if (r < 1e-6) {
    return [[x, y], [x + w, y], [x + w, y + h], [x, y + h]];
  }
  const corners = [
    { cx: x + w - r, cy: y + r, start: -Math.PI / 2, end: 0 },
    { cx: x + w - r, cy: y + h - r, start: 0, end: Math.PI / 2 },
    { cx: x + r, cy: y + h - r, start: Math.PI / 2, end: Math.PI },
    { cx: x + r, cy: y + r, start: Math.PI, end: (3 * Math.PI) / 2 },
  ];
  const pts = [];
  for (const c of corners) {
    for (let i = 0; i <= segmentsPerCorner; i++) {
      const a = c.start + ((c.end - c.start) * i) / segmentsPerCorner;
      pts.push([c.cx + r * Math.cos(a), c.cy + r * Math.sin(a)]);
    }
  }
  return pts;
}
