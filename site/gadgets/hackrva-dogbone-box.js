// @name HackRVA Dogbone Finger Box
// @description Generates 5 or 6 interlocking box panels with automatic CNC dogbone corner reliefs.
// @param boxWidth length 10 "Box width (X)"
// @param boxDepth length 6 "Box depth (Y)"
// @param boxHeight length 4 "Box height (Z)"
// @param thickness length 0.5 "Material thickness"
// @param fingerWidth length 1 "Finger width"
// @param clearance length 0.01 "Fit clearance"
// @param bitDiameter length 0.25 "Endmill diameter"
// @param includeLid bool true "Include lid panel"
// @param addToolpaths bool true "Add profile toolpath"

(function () {
  "use strict";
  var p = loftline.params;
  var inch = loftline.inch;
  function finiteVal(val, fallback, label) {
    if (val === undefined || val === null || val === "") return fallback;
    if (typeof val !== "number" || !Number.isFinite(val)) {
      throw new Error(label + " must be a finite number.");
    }
    return val;
  }
  var rawW = finiteVal(p.boxWidth, 10 * inch, "Box width");
  var rawD = finiteVal(p.boxDepth, 6 * inch, "Box depth");
  var rawH = finiteVal(p.boxHeight, 4 * inch, "Box height");
  var rawT = finiteVal(p.thickness, 0.5 * inch, "Material thickness");
  var rawFw = finiteVal(p.fingerWidth, 1 * inch, "Finger width");
  var rawClr = finiteVal(p.clearance, 0.01 * inch, "Fit clearance");
  var rawBitD = finiteVal(p.bitDiameter, 0.25 * inch, "Endmill diameter");
  var W = rawW > 0 ? rawW : 10 * inch;
  var D = rawD > 0 ? rawD : 6 * inch;
  var H = rawH > 0 ? rawH : 4 * inch;
  var T = rawT > 0 ? rawT : 0.5 * inch;
  var fw = rawFw > T ? rawFw : Math.max(1 * inch, T * 1.5);
  var clr = rawClr >= 0 ? rawClr : 0.01 * inch;
  var bitD = rawBitD > 0 ? rawBitD : 0.25 * inch;
  var r = bitD / 2;
  var gap = Math.max(bitD * 2.5, 0.6 * inch);
  if (T * 2 + bitD >= Math.min(W, D, H) - 1e-6) {
    throw new Error("Material thickness leaves too little wall between opposite slots and dogbone reliefs (2 x thickness + bit diameter must be smaller than width, depth, and height).");
  }

  function norm(dx, dy) {
    var l = Math.sqrt(dx * dx + dy * dy);
    return l > 1e-12 ? [dx / l, dy / l] : [0, 0];
  }

  function applyDogbones(pts) {
    var out = [];
    var n = pts.length;
    var count = 0;
    for (var i = 0; i < n; i++) {
      var prev = pts[(i - 1 + n) % n];
      var curr = pts[i];
      var next = pts[(i + 1) % n];
      var dIn = norm(curr[0] - prev[0], curr[1] - prev[1]);
      var dOut = norm(next[0] - curr[0], next[1] - curr[1]);
      var cross = dIn[0] * dOut[1] - dIn[1] * dOut[0];
      var lenIn = Math.sqrt((curr[0] - prev[0]) * (curr[0] - prev[0]) + (curr[1] - prev[1]) * (curr[1] - prev[1]));
      var lenOut = Math.sqrt((next[0] - curr[0]) * (next[0] - curr[0]) + (next[1] - curr[1]) * (next[1] - curr[1]));
      if (cross < -1e-4 && lenIn > 1e-5 && lenOut > 1e-5) {
        var u = norm(dIn[0] - dOut[0], dIn[1] - dOut[1]);
        var ideal = r * Math.SQRT2;
        var setback = Math.min(ideal, Math.min(lenIn, lenOut) * 0.48);
        var entry = [curr[0] - dIn[0] * setback, curr[1] - dIn[1] * setback];
        var exit = [curr[0] + dOut[0] * setback, curr[1] + dOut[1] * setback];
        var steps = 10;
        if (Math.abs(setback - ideal) < 1e-6) {
          var center = [curr[0] - r * u[0], curr[1] - r * u[1]];
          var aStart = Math.atan2(entry[1] - center[1], entry[0] - center[0]);
          var aEnd = Math.atan2(exit[1] - center[1], exit[0] - center[0]);
          var sweep = aEnd - aStart;
          var midAngle = aStart + sweep / 2;
          if (Math.cos(midAngle) * u[0] + Math.sin(midAngle) * u[1] < 0) {
            sweep += sweep >= 0 ? -Math.PI * 2 : Math.PI * 2;
          }
          for (var s = 0; s <= steps; s++) {
            var a = aStart + (sweep * s) / steps;
            out.push([center[0] + r * Math.cos(a), center[1] + r * Math.sin(a)]);
          }
        } else {
          var midX = (entry[0] + exit[0]) / 2;
          var midY = (entry[1] + exit[1]) / 2;
          var distToCorner = (curr[0] - midX) * u[0] + (curr[1] - midY) * u[1];
          for (var j = 0; j <= steps; j++) {
            var t = j / steps;
            var push = Math.sin(Math.PI * t) * Math.max(0, distToCorner);
            out.push([
              entry[0] * (1 - t) + exit[0] * t + u[0] * push,
              entry[1] * (1 - t) + exit[1] * t + u[1] * push,
            ]);
          }
        }
        count++;
      } else {
        out.push([curr[0], curr[1]]);
      }
    }
    return { points: out, reliefs: count };
  }

  function fingerEdge(p0, p1, outward, mode) {
    var dx = p1[0] - p0[0];
    var dy = p1[1] - p0[1];
    var len = Math.sqrt(dx * dx + dy * dy);
    if (mode === "flat" || len < fw * 1.5) return [[p0[0], p0[1]]];
    var ux = dx / len;
    var uy = dy / len;
    var count = Math.max(3, Math.floor(len / fw));
    if (count % 2 === 0) count += 1;
    if (!Number.isFinite(count) || count > 99) {
      throw new Error("Fingers per edge exceed the 99 safety limit (" + count + "). Increase finger width or reduce box size.");
    }
    var seg = len / count;
    if (!Number.isFinite(seg) || clr >= seg - 1e-6) {
      throw new Error("Fit clearance must be smaller than finger segment width to prevent self-intersecting joints.");
    }
    var pts = [[p0[0], p0[1]]];
    for (var i = 0; i < count; i++) {
      var s0 = i * seg;
      var s1 = (i + 1) * seg;
      if (mode === "tabs" && i % 2 === 1) {
        var t0 = s0 + clr / 2;
        var t1 = s1 - clr / 2;
        pts.push([p0[0] + ux * t0, p0[1] + uy * t0]);
        pts.push([p0[0] + ux * t0 + outward[0] * T, p0[1] + uy * t0 + outward[1] * T]);
        pts.push([p0[0] + ux * t1 + outward[0] * T, p0[1] + uy * t1 + outward[1] * T]);
        pts.push([p0[0] + ux * t1, p0[1] + uy * t1]);
      } else if (mode === "slots" && i % 2 === 1) {
        var k0 = s0 - clr / 2;
        var k1 = s1 + clr / 2;
        pts.push([p0[0] + ux * k0, p0[1] + uy * k0]);
        pts.push([p0[0] + ux * k0 - outward[0] * T, p0[1] + uy * k0 - outward[1] * T]);
        pts.push([p0[0] + ux * k1 - outward[0] * T, p0[1] + uy * k1 - outward[1] * T]);
        pts.push([p0[0] + ux * k1, p0[1] + uy * k1]);
      } else if (i > 0) {
        pts.push([p0[0] + ux * s0, p0[1] + uy * s0]);
      }
    }
    return pts;
  }

  function makePanel(w, h, modes) {
    var raw = []
      .concat(fingerEdge([0, 0], [w, 0], [0, -1], modes.bottom))
      .concat(fingerEdge([w, 0], [w, h], [1, 0], modes.right))
      .concat(fingerEdge([w, h], [0, h], [0, 1], modes.top))
      .concat(fingerEdge([0, h], [0, 0], [-1, 0], modes.left));
    var dedup = [];
    for (var i = 0; i < raw.length; i++) {
      var prev = dedup[dedup.length - 1];
      if (!prev || Math.abs(raw[i][0] - prev[0]) > 1e-5 || Math.abs(raw[i][1] - prev[1]) > 1e-5) {
        dedup.push(raw[i]);
      }
    }
    if (dedup.length > 1) {
      var first = dedup[0];
      var last = dedup[dedup.length - 1];
      if (Math.abs(first[0] - last[0]) < 1e-5 && Math.abs(first[1] - last[1]) < 1e-5) {
        dedup.pop();
      }
    }
    return applyDogbones(dedup);
  }

  loftline.layer("CUT_OUTSIDE", "#0EA5E9");

  var topMode = p.includeLid ? "slots" : "flat";
  var defs = [
    { name: "Bottom", w: W, h: D, modes: { bottom: "tabs", right: "tabs", top: "tabs", left: "tabs" } },
    { name: "Front", w: W, h: H, modes: { bottom: "slots", right: "tabs", top: topMode, left: "tabs" } },
    { name: "Back", w: W, h: H, modes: { bottom: "slots", right: "tabs", top: topMode, left: "tabs" } },
    { name: "Left", w: D, h: H, modes: { bottom: "slots", right: "slots", top: topMode, left: "slots" } },
    { name: "Right", w: D, h: H, modes: { bottom: "slots", right: "slots", top: topMode, left: "slots" } },
  ];
  if (p.includeLid) {
    defs.push({ name: "Lid", w: W, h: D, modes: { bottom: "tabs", right: "tabs", top: "tabs", left: "tabs" } });
  }

  var panelIds = [];
  var totalReliefs = 0;
  var colX = 0;
  var rowY = 0;
  var rowMaxH = 0;

  for (var idx = 0; idx < defs.length; idx++) {
    if (idx === 3) {
      colX = 0;
      rowY += rowMaxH + gap + T * 2;
      rowMaxH = 0;
    }
    var def = defs[idx];
    var built = makePanel(def.w, def.h, def.modes);
    totalReliefs += built.reliefs;
    var ox = colX + T;
    var oy = rowY + T;
    if (!Number.isFinite(ox + def.w) || !Number.isFinite(oy + def.h)) {
      throw new Error("Box layout dimensions overflowed finite bounds.");
    }

    var pb = loftline.path();
    pb.moveTo(built.points[0][0] + ox, built.points[0][1] + oy);
    for (var q = 1; q < built.points.length; q++) {
      pb.lineTo(built.points[q][0] + ox, built.points[q][1] + oy);
    }
    pb.close();

    panelIds.push(
      loftline.addShape([pb], {
        layer: "CUT_OUTSIDE",
        name: def.name + " Panel",
      })
    );

    colX += def.w + gap + T * 2;
    if (def.h > rowMaxH) rowMaxH = def.h;
  }

  if (p.addToolpaths) {
    loftline.addToolpath("profile", panelIds, {
      name: "Box Panel Cutouts",
      side: "outside",
      depth: T,
    });
  }

  loftline.message(
    "Drew " + panelIds.length + " finger-joint box panels with " + totalReliefs + " dogbone reliefs."
  );
})();
