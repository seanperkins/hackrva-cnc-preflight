# HackRVA LoftLine Gadgets

Three ready-to-run JavaScript Gadgets built against LoftLine's `loftline.*` Gadget API:

1. **`hackrva-bench-dog-grid.js`** — MFT / spoilboard bench-dog hole grid (20 mm or 3/4 in) with optional `pocket` or `drill` + outside profile toolpaths.
2. **`hackrva-router-bit-tray.js`** — Router bit (1/2", 1/4", 1/8" shank) and ER20 collet organizer tray with rounded perimeter and automatic toolpaths.
3. **`hackrva-dogbone-box.js`** — 5- or 6-panel interlocking finger-joint box with exact CNC dogbone corner reliefs on every internal slot corner.

## Install in LoftLine

1. Open LoftLine and choose **`Gadgets > Open Gadgets Folder`**.
2. Copy any (or all) `.js` files from this directory into that folder.
3. Choose **`Gadgets > Reload Gadgets`**.
4. Run them from the **`Gadgets`** menu. Each run is a single undo step; length defaults are specified in inches and automatically scaled when your document is in millimeters.

## Offline Verification

These gadgets are verified against a faithful mock of LoftLine's `GadgetAPI.swift` / `GadgetHost.swift` / `GadgetScript.swift` runtime:

```bash
node --test tests/loftline-gadgets.test.mjs
```
