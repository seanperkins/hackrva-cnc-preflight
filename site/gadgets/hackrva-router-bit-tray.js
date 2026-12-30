// @name HackRVA Router Bit Tray
// @description Draws a router bit and ER20 collet organizer tray with shank holes, collet pockets, and rounded perimeter.
// @param halfCount integer 6 "1/2-in shank holes"
// @param quarterCount integer 8 "1/4-in shank holes"
// @param eighthCount integer 8 "1/8-in shank holes"
// @param er20Count integer 4 "ER20 collet pockets"
// @param clearance length 0.02 "Hole clearance"
// @param margin length 0.75 "Tray border margin"
// @param addToolpaths bool true "Add toolpaths automatically"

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
  var rawClearance = finiteVal(p.clearance, 0.02 * inch, "Hole clearance");
  var rawMargin = finiteVal(p.margin, 0.75 * inch, "Tray border margin");
  var clearance = rawClearance >= 0 ? rawClearance : 0.02 * inch;
  var margin = rawMargin >= 0.2 * inch ? rawMargin : 0.75 * inch;
  var rawStockT = loftline.material.thickness;
  if (rawStockT !== undefined && rawStockT !== null && !Number.isFinite(rawStockT)) {
    throw new Error("Material thickness must be a finite number.");
  }
  var stockT = rawStockT > 0 ? rawStockT : 0.75 * inch;
  var pocketDepth = Math.min(stockT * 0.72, 0.5 * inch);

  var specs = [
    { label: '1/2" Bit', count: Math.max(0, Math.floor(finiteVal(p.halfCount, 6, '1/2" Bit count'))), dia: 0.5 * inch + clearance, pitch: 1.15 * inch, layer: "DRILL" },
    { label: '1/4" Bit', count: Math.max(0, Math.floor(finiteVal(p.quarterCount, 8, '1/4" Bit count'))), dia: 0.25 * inch + clearance, pitch: 0.85 * inch, layer: "DRILL" },
    { label: '1/8" Bit', count: Math.max(0, Math.floor(finiteVal(p.eighthCount, 8, '1/8" Bit count'))), dia: 0.125 * inch + clearance, pitch: 0.75 * inch, layer: "DRILL" },
    { label: "ER20 Collet", count: Math.max(0, Math.floor(finiteVal(p.er20Count, 4, "ER20 Collet count"))), dia: 1.02 * inch + clearance, pitch: 1.65 * inch, layer: "POCKET" },
  ];

  var rows = [];
  var totalHoles = 0;
  for (var i = 0; i < specs.length; i++) {
    if (specs[i].count > 200) {
      throw new Error(specs[i].label + " count exceeds the 200-hole per row limit.");
    }
    if (specs[i].count > 1 && specs[i].dia >= specs[i].pitch - 1e-6) {
      throw new Error(specs[i].label + " holes overlap at current clearance. Reduce hole clearance.");
    }
    totalHoles += specs[i].count;
    if (specs[i].count > 0) rows.push(specs[i]);
  }
  if (totalHoles > 600) {
    throw new Error("Total holes and collet pockets exceed the 600 limit (" + totalHoles + ").");
  }
  if (rows.length === 0) {
    throw new Error("Set at least one bit or collet count above 0.");
  }

  var rowGap = 0.65 * inch;
  var maxSpan = 0;
  var sumDia = 0;
  for (var r = 0; r < rows.length; r++) {
    var span = (rows[r].count - 1) * rows[r].pitch + rows[r].dia;
    if (span > maxSpan) maxSpan = span;
    sumDia += rows[r].dia;
  }

  var trayW = maxSpan + margin * 2;
  var trayH = sumDia + (rows.length - 1) * rowGap + margin * 2;
  if (!Number.isFinite(trayW) || !Number.isFinite(trayH)) {
    throw new Error("Tray dimensions overflowed finite bounds.");
  }

  loftline.layer("CUT_OUTSIDE", "#0EA5E9");
  loftline.layer("DRILL", "#10B981");
  loftline.layer("POCKET", "#A855F7");

  var trayId = loftline.rectangle(0, 0, trayW, trayH, {
    cornerRadius: 0.25 * inch,
    layer: "CUT_OUTSIDE",
    name: "Router Bit Tray",
  });

  var drillIds = [];
  var pocketIds = [];
  var yCursor = margin;

  for (var j = 0; j < rows.length; j++) {
    var row = rows[j];
    var cy = yCursor + row.dia / 2;
    var rowSpan = (row.count - 1) * row.pitch;
    var startX = (trayW - rowSpan) / 2;
    for (var k = 0; k < row.count; k++) {
      var id = loftline.circle(startX + k * row.pitch, cy, row.dia / 2, {
        layer: row.layer,
        name: row.label + " " + (k + 1),
      });
      if (row.layer === "POCKET") pocketIds.push(id);
      else drillIds.push(id);
    }
    yCursor += row.dia + rowGap;
  }

  if (p.addToolpaths) {
    if (drillIds.length > 0) {
      loftline.addToolpath("drill", drillIds, { name: "Bit Shank Holes", depth: pocketDepth });
    }
    if (pocketIds.length > 0) {
      loftline.addToolpath("pocket", pocketIds, { name: "ER20 Collet Pockets", depth: pocketDepth });
    }
    loftline.addToolpath("profile", [trayId], {
      name: "Tray Perimeter",
      side: "outside",
      depth: stockT,
    });
  }

  loftline.message(
    "Created router bit tray with " + drillIds.length + " bit holes and " + pocketIds.length + " ER20 collet pockets."
  );
})();
