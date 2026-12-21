/**
 * Exact geometric dogbone fillet relief generator for internal polygon corners.
 *
 * For a concave 90-degree corner cut by a round endmill of radius `r`, the
 * closest center the cutter can sit while passing right through the sharp corner
 * lies at distance `r` from the corner along the interior air bisector (-u).
 * Tracing a circular arc of radius `r` around that center enters the incoming
 * edge at distance `r * sqrt(2)` before the corner, passes exactly through the
 * corner (creating a clean `0.293 * r` crescent relief on each wall), and exits
 * the outgoing edge at distance `r * sqrt(2)` after the corner.
 */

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

/**
 * Compute dogbone arc metadata for a single internal corner.
 * Returns `{ center, radius, entry, exit, apex, arcPoints }` or `null` if invalid.
 */
export function computeDogboneCorner(prev, curr, next, bitDiameter, options = {}) {
  const r = bitDiameter / 2;
  if (!(r > 0)) return null;

  const arcSteps = options.arcSteps ?? 10;
  const orientation = options.orientation ?? 1; // +1 for CCW outer solid, -1 for CW hole

  const [dInX, dInY] = normalize(curr[0] - prev[0], curr[1] - prev[1]);
  const [dOutX, dOutY] = normalize(next[0] - curr[0], next[1] - curr[1]);
  const lenIn = Math.hypot(curr[0] - prev[0], curr[1] - prev[1]);
  const lenOut = Math.hypot(next[0] - curr[0], next[1] - curr[1]);

  if (lenIn < 1e-6 || lenOut < 1e-6) return null;

  // Cross product identifies concave corners relative to solid orientation.
  const cross = dInX * dOutY - dInY * dOutX;
  const isConcave = orientation > 0 ? cross < -1e-4 : cross > 1e-4;
  if (!isConcave) return null;

  // Check corner angle (dogbone relief targets ~60°–150° internal corners)
  const dot = Math.max(-1, Math.min(1, dInX * dOutX + dInY * dOutY));
  if (dot < -0.5 || dot > 0.85) return null;

  // Bisector pointing into the solid material (for CCW outer right turn, dIn - dOut points into solid).
  const [uSolidX, uSolidY] = normalize(dInX - dOutX, dInY - dOutY);
  const center = [curr[0] - r * uSolidX, curr[1] - r * uSolidY];

  // For a 90° corner, entry and exit distance along each adjacent edge is r * sqrt(2).
  // Clamp safely to 48% of adjacent edge lengths so adjacent dogbones never invert on narrow fingers.
  const cosHalf = Math.max(0.2, Math.min(0.95, Math.abs(dInX * uSolidX + dInY * uSolidY)));
  const idealSetback = 2 * r * cosHalf;
  const maxSetback = Math.min(lenIn, lenOut) * 0.48;
  const setback = Math.min(idealSetback, maxSetback);

  const entry = [curr[0] - dInX * setback, curr[1] - dInY * setback];
  const exit = [curr[0] + dOutX * setback, curr[1] + dOutY * setback];

  // Bulge apex into solid at the classic 45° dogbone pocket depth (passes through `curr` for exact corner clearance).
  const apexDepth = r * (options.overcutFactor ?? 0.293);
  const apex = [curr[0] + uSolidX * apexDepth, curr[1] + uSolidY * apexDepth];

  // Build smooth arc points from entry -> apex -> exit (exact circular arc centered at `center`).
  const arcPoints = [];
  if (Math.abs(setback - idealSetback) < 1e-6 && !(options.overcutFactor > 0)) {
    const aStart = Math.atan2(entry[1] - center[1], entry[0] - center[0]);
    const aEnd = Math.atan2(exit[1] - center[1], exit[0] - center[0]);
    let sweep = aEnd - aStart;
    if (sweep <= -Math.PI) sweep += Math.PI * 2;
    if (sweep > Math.PI) sweep -= Math.PI * 2;
    for (let i = 0; i <= arcSteps; i++) {
      const t = i / arcSteps;
      const a = aStart + sweep * t;
      arcPoints.push([center[0] + r * Math.cos(a), center[1] + r * Math.sin(a)]);
    }
  } else {
    // Classic dogbone pocket: smooth semicircle bulge pushed into the solid corner.
    const lobeDepth = Math.max(apexDepth, r * (options.overcutFactor ? 1 + options.overcutFactor : 1) * 0.414);
    for (let i = 0; i <= arcSteps; i++) {
      const t = i / arcSteps;
      const base = [
        entry[0] * (1 - t) + exit[0] * t,
        entry[1] * (1 - t) + exit[1] * t,
      ];
      const push = Math.sin(Math.PI * t) * lobeDepth;
      arcPoints.push([base[0] + uSolidX * push, base[1] + uSolidY * push]);
    }
  }

  return {
    corner: curr,
    center,
    radius: r,
    entry,
    exit,
    apex,
    setback,
    uSolid: [uSolidX, uSolidY],
    arcPoints,
  };
}

/**
 * Return a new closed polygon with classic dogbone relief arcs inserted at every
 * internal (concave) corner.
 */
export function applyDogbones(points, bitDiameter, options = {}) {
  if (!Array.isArray(points) || points.length < 4 || !(bitDiameter > 0)) {
    return { points: points ? points.map((p) => [p[0], p[1]]) : [], reliefs: [] };
  }

  const area = polygonSignedArea(points);
  // For an outer part contour, CCW (area > 0) means solid is inside.
  // For an internal cutout hole (`isHole: true`), flip orientation so solid is outside.
  const isHole = Boolean(options.isHole);
  const orientation = isHole ? (area > 0 ? -1 : 1) : (area >= 0 ? 1 : -1);

  const out = [];
  const reliefs = [];
  const n = points.length;

  for (let i = 0; i < n; i++) {
    const prev = points[(i - 1 + n) % n];
    const curr = points[i];
    const next = points[(i + 1) % n];
    const relief = computeDogboneCorner(prev, curr, next, bitDiameter, {
      ...options,
      orientation,
    });
    if (relief) {
      reliefs.push({ index: i, ...relief });
      for (const pt of relief.arcPoints) {
        out.push(pt);
      }
    } else {
      out.push([curr[0], curr[1]]);
    }
  }

  return { points: out, reliefs };
}

/**
 * Build a rectangular slot notch with optional circular dogbone relief holes at its two bottom corners.
 * Helpful when rendering crisp visual dogbone tabs/slots where every internal corner is guaranteed clear.
 */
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
