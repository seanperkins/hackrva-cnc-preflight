// @name HackRVA Bench Dog Grid
// @description Draws an MFT or spoilboard bench-dog hole grid and adds drill/bore and perimeter toolpaths.
// @param boardWidth length 24 "Board width"
// @param boardHeight length 24 "Board height"
// @param holeDiameter length 0.75 "Dog hole diameter"
// @param pitch length 4 "Hole spacing (pitch)"
// @param margin length 2 "Edge margin"
// @param addToolpaths bool true "Add toolpaths automatically"
// @param toolpathMode choice pocket|drill "Hole toolpath kind"

(function () {
  "use strict";
  var p = loftline.params;
  function finiteVal(val, fallback, label) {
    if (val === undefined || val === null || val === "") return fallback;
    if (typeof val !== "number" || !Number.isFinite(val)) {
      throw new Error(label + " must be a finite number.");
    }
    return val;
  }
  var rawW = finiteVal(p.boardWidth, 24 * loftline.inch, "Board width");
  var rawH = finiteVal(p.boardHeight, 24 * loftline.inch, "Board height");
  var rawHoleD = finiteVal(p.holeDiameter, 0.75 * loftline.inch, "Dog hole diameter");
  var rawPitch = finiteVal(p.pitch, 4 * loftline.inch, "Hole spacing (pitch)");
  var rawMargin = finiteVal(p.margin, 2 * loftline.inch, "Edge margin");
  var boardW = rawW > 0 ? rawW : 24 * loftline.inch;
  var boardH = rawH > 0 ? rawH : 24 * loftline.inch;
  var holeD = rawHoleD > 0 ? rawHoleD : 0.75 * loftline.inch;
  if (rawPitch > 0 && rawPitch <= holeD) {
    throw new Error("Hole pitch must be greater than dog hole diameter so holes do not overlap.");
  }
  var pitch = rawPitch > holeD ? rawPitch : Math.max(4 * loftline.inch, holeD * 1.5);
  var margin = rawMargin >= 0 ? rawMargin : 2 * loftline.inch;
  var stockT = loftline.material.thickness;
  if (stockT !== undefined && stockT !== null && !Number.isFinite(stockT)) {
    throw new Error("Material thickness must be a finite number.");
  }
  var depth = stockT > 0 ? stockT : 0.75 * loftline.inch;
  if (margin + 1e-9 < holeD / 2) {
    throw new Error("Edge margin must be at least half the dog hole diameter.");
  }
  if (!Number.isFinite(margin * 2) || boardW + 1e-9 < margin * 2 || boardH + 1e-9 < margin * 2) {
    throw new Error("Board dimensions must be at least twice the edge margin.");
  }

  var usableW = Math.max(0, boardW - margin * 2);
  var usableH = Math.max(0, boardH - margin * 2);
  var cols = Math.max(1, Math.floor(usableW / pitch + 1e-9) + 1);
  var rows = Math.max(1, Math.floor(usableH / pitch + 1e-9) + 1);
  if (!Number.isFinite(cols * rows) || cols * rows > 1600) {
    throw new Error("Bench dog grid exceeds the 1600-hole safety limit (" + (cols * rows) + " holes).");
  }

  var startX = (boardW - (cols - 1) * pitch) / 2;
  var startY = (boardH - (rows - 1) * pitch) / 2;
  var radius = holeD / 2;
  if (!Number.isFinite(pitch) || !Number.isFinite(startX) || !Number.isFinite(startY)) {
    throw new Error("Bench dog grid spacing overflowed finite bounds.");
  }

  loftline.layer("CUT_OUTSIDE", "#0EA5E9");
  loftline.layer("DRILL", "#10B981");

  var boardId = loftline.rectangle(0, 0, boardW, boardH, {
    layer: "CUT_OUTSIDE",
    name: "Bench Dog Board",
  });

  var holeIds = [];
  for (var r = 0; r < rows; r++) {
    for (var c = 0; c < cols; c++) {
      holeIds.push(
        loftline.circle(startX + c * pitch, startY + r * pitch, radius, {
          layer: "DRILL",
          name: "Dog Hole " + (r + 1) + "-" + (c + 1),
        })
      );
    }
  }

  if (p.addToolpaths) {
    var mode = p.toolpathMode === "drill" ? "drill" : "pocket";
    loftline.addToolpath(mode, holeIds, {
      name: "Bench Dog Holes",
      depth: depth,
    });
    loftline.addToolpath("profile", [boardId], {
      name: "Board Perimeter",
      side: "outside",
      depth: depth,
    });
  }

  loftline.message(
    "Drew " + holeIds.length + " bench-dog holes (" + cols + " x " + rows + ") in " + loftline.units + "."
  );
})();
