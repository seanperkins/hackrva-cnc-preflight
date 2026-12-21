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
  var boardW = p.boardWidth > 0 ? p.boardWidth : 24 * loftline.inch;
  var boardH = p.boardHeight > 0 ? p.boardHeight : 24 * loftline.inch;
  var holeD = p.holeDiameter > 0 ? p.holeDiameter : 0.75 * loftline.inch;
  var pitch = p.pitch > holeD ? p.pitch : 4 * loftline.inch;
  var margin = p.margin >= 0 ? p.margin : 2 * loftline.inch;
  var depth = loftline.material.thickness > 0 ? loftline.material.thickness : 0.75 * loftline.inch;
  if (margin + 1e-9 < holeD / 2) {
    throw new Error("Edge margin must be at least half the dog hole diameter.");
  }
  if (boardW + 1e-9 < margin * 2 || boardH + 1e-9 < margin * 2) {
    throw new Error("Board dimensions must be at least twice the edge margin.");
  }

  loftline.layer("CUT_OUTSIDE", "#0EA5E9");
  loftline.layer("DRILL", "#10B981");

  var usableW = Math.max(0, boardW - margin * 2);
  var usableH = Math.max(0, boardH - margin * 2);
  var cols = Math.max(1, Math.floor(usableW / pitch + 1e-9) + 1);
  var rows = Math.max(1, Math.floor(usableH / pitch + 1e-9) + 1);
  if (cols * rows > 1600) {
    throw new Error("Bench dog grid exceeds the 1600-hole safety limit (" + (cols * rows) + " holes).");
  }

  var boardId = loftline.rectangle(0, 0, boardW, boardH, {
    layer: "CUT_OUTSIDE",
    name: "Bench Dog Board",
  });
  var startX = (boardW - (cols - 1) * pitch) / 2;
  var startY = (boardH - (rows - 1) * pitch) / 2;
  var radius = holeD / 2;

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
