# HackRVA CNC Pre-Flight & Parametric Templates

Zero-install, 100% client-side web tool for **HackRVA** (Richmond, VA) members — plus matching **LoftLine JavaScript Gadgets**.

## What's Included

1. **G-Code Pre-Flight Safety Linter + 2D/Z-Profile Viewer** (`site/js/linter/`)
   - Built-in profiles (with editable overrides) for **Avid CNC PRO6096 (Mach4)** and **X-Carve 750/1000 mm (GRBL)**.
   - Modal parser supporting comments `(...)` / `;`, `N...` line numbers, `G20`/`G21`, `G90`/`G91`, `G90.1`/`G91.1`, `G54`–`G59`, `G0`–`G3` (`I`/`J`/`R` arc validation), `F`, `S`, `M3`/`M4`/`M5`, `T`/`M6`, `M2`/`M30`.
   - 13 shop-floor safety checks with 1-based line numbers, fix guidance, and click-to-highlight XY/Z visualization.
   - 2 built-in samples: a clean Avid sign job and an intentionally flawed "Shop Horror Show".
2. **Parametric DXF R12 + SVG Shop Jig & Furniture Generator** (`site/js/parametric/`)
   - Valid DXF R12 (`AC1009`) + 1:1 SVG exports with explicit layers (`CUT_OUTSIDE`, `CUT_INSIDE`, `POCKET`, `DRILL`), unit headers (`$INSUNITS`), and cut lists.
   - Geometric dogbone corner relief generator for internal CNC corners.
   - 5 templates: MFT/Spoilboard Bench Dog Grid, Router Bit & ER20 Collet Tray, Avid T-Track Hold-Down & Cam Clamps, Dogbone Finger-Joint Shop Box (5 or 6 panels), and Slotted Cross-Lap Divider / Table Base.
3. **LoftLine Gadgets** (`site/gadgets/`)
   - Single source of truth used both for direct download in the web UI and for copying into LoftLine (`Gadgets > Open Gadgets Folder`).
   - `hackrva-bench-dog-grid.js`
   - `hackrva-router-bit-tray.js`
   - `hackrva-dogbone-box.js`

## Run Locally & Test

No npm install or build step required:

```bash
# Run offline unit tests (Node 20+)
node --test tests/*.test.mjs

# Serve locally in a browser
python3 -m http.server --directory site 8080
```

## Security & Offline Guarantee

- Zero external dependencies and zero network requests (`connect-src 'none'` CSP).
- Zero `innerHTML` anywhere in `site/`.
- Member G-code never leaves the browser on the shop PC.

## Deploy

Deploys directly as a static site to Netlify (`netlify.toml` publishes `site/`) or GitHub Pages.
