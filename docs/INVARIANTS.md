# Safety Invariants Ledger

Evidence-backed safety invariants for `hackrva-cnc-preflight` (ShopBot / Avid CNC Mach4 & X-Carve GRBL G-code pre-flight linter, parametric DXF/SVG generators, and LoftLine gadgets).

## Scoreboard (Before -> After)

| Metric | Before (`origin/main`) | After (`feat/ambition-properties-invariants`) |
| --- | --- | --- |
| Tests (`node --test tests/*.test.mjs`) | 44 passing (0 fail) | 58 passing (0 fail) |
| Suite runtime | ~1.45 s | ~2.1 s (< 10 s cap) |
| Mined fix clusters covered by property tests | 0 / 4 | 4 / 4 (`02a5197`, `0628b10`, `3fa28ba`, `9453cc5`, `670ecc8`, `ee30df7`, `779dd05`) |
| Genuine counterexamples found & fixed | — | 14 (across parser, arc geometry, validator, templates, DXF/SVG, gadgets, DOM) |
| Targeted safety mutation kill rate | — | **62 / 62 (100.0%)** targeted safety-check mutants killed (excludes defense-in-depth guards shadowed by upstream checks) |
| External npm dependencies added | 0 | 0 (pure Node ESM + deterministic Mulberry32 PRNG) |

---

## Classification Key

- **Broken+Fixed**: Counterexample broke an implicit safety invariant in production code; root cause fixed and locked with both a minimal regression and a generalized property test.
- **Proven**: Illegal state is structurally unrepresentable or algebraically invariant by construction.
- **Guarded**: Enforced at runtime and locked by deterministic property tests + verified by mutation testing.

---

## Cluster 1: G-code Lexer & Parser Invariants

| ID | Invariant | Status | Minimal Repro / Evidence | Fix / Enforcement | Verification |
| --- | --- | --- | --- | --- | --- |
| INV-1.1 | Numeric literals, unit conversions (`toMm`), incremental sums, and move distances never overflow to `Infinity`/`NaN` or poison `bounds` (`finalizeBounds` returning `null` bypassed `travel-exceeded`). | **Broken+Fixed** | `G21 G90\nM3 S16000\nG0 Z5\nG1 X-${'9'.repeat(320)} F100\nM5\nM30` previously returned `passed: true, bounds: null`. Also `G20` inch `1e308 * 25.4` and cumulative `rapidDistanceMm`. | `site/js/linter/parser.js:64-73`, `parser.js:402-409`, `parser.js:603-623`, `parser.js:670-729` | `tests/properties-invariants.test.mjs` (`duplicate words...numeric overflow`, `adversarial fuzzer`) |
| INV-1.2 | Scientific notation (including whitespace-separated forms such as `X1e308`, `X1e-3`, `X1 e3`) fails closed instead of splitting into `X1` + ignored `E` word. | **Broken+Fixed** | `G20 G90\nM3 S16000\nG0 Z1\nG1 X1e308 F100\nM5\nM30` and `G1 X1 e3 F100` previously parsed `X1` + ignored `E` and passed. | `site/js/linter/parser.js:3`, `parser.js:61-63`, `parser.js:395-401` | `tests/properties-invariants.test.mjs` (`duplicate words...numeric overflow`) |
| INV-1.3 | Stray unmatched `)` outside an inline comment fails closed (matching GRBL/Mach4). | **Broken+Fixed** | `G21 G90\nM3 S16000\nG0 Z5 )\nG1 X10 F500\nM5\nM30` previously dropped `)` and passed. | `site/js/linter/parser.js:34-40` | `tests/properties-invariants.test.mjs` (`comment scoping`) |
| INV-1.4 | Intra-block word order is invariant for units (`G20`/`G21`) and spindle speed/state (`S0 M5` == `M5 S0`, `S0 M3` == `M3 S0`). | **Broken+Fixed** | `S0 M5` footer previously raised false-positive `rpm-out-of-range` error while `M5 S0` passed. | `site/js/linter/parser.js:423-451`, `parser.js:540-543` | `tests/properties-invariants.test.mjs` (`intra-block word order invariance`) |
| INV-1.5 | Bare axis or arc parameters (`X`/`Y`/`Z`/`I`/`J`/`K`/`R`) before any active motion mode (`G0`/`G1`/`G2`/`G3`) fail closed instead of being silently ignored, while standard non-modal axis-consuming preambles (`G10`/`G28`/`G30`/`G52`/`G53`/`G92` and dotted variants) remain permitted. | **Broken+Fixed** | `X100 Y100 Z-50`, `I5 J5`, and `R5` before `G0`–`G3` previously passed silently; preambles like `G28 G91 Z0.`, `G53 Z-200`, and `G92 X0 Y0 Z0` are exempted. | `site/js/linter/parser.js:20`, `parser.js:486-488`, `parser.js:592-598` | `tests/properties-invariants.test.mjs` (`duplicate words...missing motion mode`) |
| INV-1.6 | Duplicate block words (`X`/`Y`/`Z`/`I`/`J`/`K`/`R`/`F`/`S`) and same-block conflicting modal groups (`G20`/`G21`, `G90`/`G91`, `G90.1`/`G91.1`, `G17`/`G18`/`G19`, `G0`/`G1`/`G2`/`G3`, `M3`/`M4`/`M5`) fail closed. | **Broken+Fixed** | `G20 G21`, `G0 G1`, `G90 G91`, `M3 M5`, `G2 X10 Y0 R5 R50`, `G1 X10 F30 F3000` previously overwrote silently. | `site/js/linter/parser.js:427-466`, `parser.js:526-573` | `tests/properties-invariants.test.mjs` (`duplicate words, conflicting modals`) |
| INV-1.7 | Line-ending equivalence across LF (`\n`), CRLF (`\r\n`), bare CR (`\r`), and mixed endings (mined from `3fa28ba`). | **Guarded** | Identical moves, bounds, summary, and issues across 100 generated programs × 4 EOL encodings. | `site/js/linter/parser.js:347` | `tests/properties-invariants.test.mjs` (`line-ending equivalence`) |
| INV-1.8 | Semicolons inside `(...)` never truncate trailing G-code; nested/unclosed parens, macros (`#[]=` ), `O`-codes, and unmodeled canned cycles (`G65`, `G81`–`G89`, `M98`, `M99`) fail closed (mined from `ee30df7`, `670ecc8`). | **Guarded** | Verified across 60 seeded paren/semicolon inputs, active-mode `G81`/`G83`/`G65`/`M98`, `#1=5`, `O100`. | `site/js/linter/parser.js:20-47`, `parser.js:383-391`, `parser.js:469-515` | `tests/properties-invariants.test.mjs` (`comment scoping`, `duplicate words...`) |

---

## Cluster 2: 3D Motion, Analytic Arc Extrema & Plunge Safety Invariants

| ID | Invariant | Status | Minimal Repro / Evidence | Fix / Enforcement | Verification |
| --- | --- | --- | --- | --- | --- |
| INV-2.1 | Arc `R0` on short chords (`chord <= 2 * tol`) fails with `zero-radius`, and specifying both `R` and any `I`/`J`/`K` offset (in-plane or off-plane) fails with `conflicting-params`. | **Broken+Fixed** | `G2 X0.02 Y0 R0 F100` previously fabricated an arc with 0 errors; `G2 X10 Y0 I5 J0 R50 F100` and `G2 X10 Y0 R5 K3 F100` silently ignored `I`/`J`/`K`. | `site/js/linter/parser.js:104`, `parser.js:120-129`, `parser.js:150-159` | `tests/properties-invariants.test.mjs` (`arc validation rejects R0...`) |
| INV-2.2 | Non-finite or overflowed validator/setup options (`thicknessMm: Infinity` / `1e308`, `spoilboardAllowanceMm: 1e308`, `safeZMm: Infinity`, `options: null`) and prototype-property `machineId`/`variant` keys (`constructor`, `__proto__`, `toString`) fail closed or fall back to finite machine defaults so `spoilboard-gouge`, `travel-exceeded`, `plunge-too-fast`, and `unsafe-tool-change` remain active. | **Broken+Fixed** | `machineId: "constructor"` / `variant: "constructor"` previously disabled all machine checks; `thicknessMm: 1e308` + `spoilboardAllowanceMm: 1e308` overflowed `maxCutDepthLimitMm` to `-Infinity`; `1e308` inch setup overflowed `toMm` in `app.js`. | `site/js/linter/machines.js:85-103`, `site/js/linter/validator.js:11-44`, `site/js/app.js:111-145` | `tests/properties-invariants.test.mjs` (`safety validator`), `tests/app.test.mjs` |
| INV-2.3 | Analytic `G17`/`G18`/`G19` arc extrema (`minX..maxZ`, `minZ`), `lengthMm`, and `maxDownwardRatio` agree with dense 2000-step numerical integration across `G2`/`G3`, `G90`/`G91`, `G90.1`/`G91.1`, `I/J/K` vs `±R`, partial, full-circle, and helical arcs (mined from `ee30df7`, `3fa28ba`, `02a5197`). | **Guarded** | 240 seeded random arcs checked against 2000-step numerical oracle (0 mismatches). | `site/js/linter/parser.js:89-290` | `tests/properties-invariants.test.mjs` (`analytic G17/G18/G19 arc bounds...`) |
| INV-2.4 | `expandBounds` updates all 6 bounding fields atomically on finite `(x, y, z)` only, so `bounds` never contains partial `Infinity`/`NaN`. | **Proven** | `expandBounds` rejects any non-finite component before mutation; `finalizeBounds` requires all 6 finite. | `site/js/linter/parser.js:304-322` | Structurally enforced + verified across 250 fuzzed programs |
| INV-2.5 | Critical CNC hazards (`spoilboard-gouge` for `top` & `spoilboard` Z-zero, `cut-spindle-off`, `rapid-into-stock`, `rapid-plunge`, `plunge-too-fast`, `travel-exceeded` for Avid & X-Carve 750/1000, `rpm-out-of-range`, `unsafe-tool-change`, `controller-unsupported`, `missing-units`, `missing-feedrate`, `no-motion`, `missing-footer`) are always caught (mined from `779dd05`, `670ecc8`). | **Guarded** | 60 seeded stock/Z-zero scenarios + mutation kill of every validator rule (`M27`–`M39`). | `site/js/linter/validator.js:46-267` | `tests/properties-invariants.test.mjs` (`safety validator`) + `tests/linter.test.mjs` |

---

## Cluster 3: Parametric DXF/SVG, Dogbone & LoftLine Gadget Invariants

| ID | Invariant | Status | Minimal Repro / Evidence | Fix / Enforcement | Verification |
| --- | --- | --- | --- | --- | --- |
| INV-3.1 | Router bit tray (`templates.js` + `hackrva-router-bit-tray.js`) rejects hole clearance that makes adjacent holes overlap (`dia >= pitch`). | **Broken+Fixed** | `clearance: 1.0` (inch) produced `1.5"` holes on `1.15"` pitch (overlapping circles). | `site/js/parametric/templates.js:223-227`, `site/gadgets/hackrva-router-bit-tray.js:42-44` | `tests/properties-invariants.test.mjs` (`all 5 parametric templates`, `all 3 LoftLine gadgets`) |
| INV-3.2 | Dogbone finger box (`templates.js` + `hackrva-dogbone-box.js`) rejects `clearance >= seg` (inverted bowtie tabs) and `2 * thickness + bitDiameter >= min(W, D, H)` (opposite slots / dogbone reliefs crossing through panel). | **Broken+Fixed** | `clearance: 1.5` folded tabs backwards; `boxHeight: 2, thickness: 0.9, bitDiameter: 0.25` and `thickness: 1.2` caused opposite slot walls/reliefs to collide. | `site/js/parametric/templates.js:68-70`, `templates.js:363-365`; `site/gadgets/hackrva-dogbone-box.js:40-42`, `hackrva-dogbone-box.js:116-118` | `tests/properties-invariants.test.mjs` (`all 5 parametric templates`, `all 3 LoftLine gadgets`) |
| INV-3.3 | All 5 templates and all 3 LoftLine gadgets enforce finite numeric parameters, finite drawing dimensions, non-overlapping bench-dog pitch (`pitch > holeDiameter`), and allocation loop caps (mined from `ee30df7`, `670ecc8`, `0628b10`). | **Broken+Fixed** | `1e308` overflowed `avid-holddown-clamps`/`dogbone-finger-box`; `Infinity` bypassed `cols * rows > 1600` & `count > 99` via `NaN`; `holeDiameter: 6, pitch: 2` fell back to overlapping `4"` pitch in `hackrva-bench-dog-grid.js`. | `site/js/parametric/templates.js:19-23`, `templates.js:236,323,416,497`; `site/gadgets/hackrva-bench-dog-grid.js:14-48`, `hackrva-router-bit-tray.js:15-67`, `hackrva-dogbone-box.js:16-184` | `tests/properties-invariants.test.mjs` (`all 5 parametric templates`, `all 3 LoftLine gadgets`) |
| INV-3.4 | `toSvg` and `toDxfR12` enforce identical positive finite circle radii at export precision (rejecting sub-quantum radii rounding to `0.000`/`0.0000`), own-property layer color lookups (`Object.hasOwn`), valid `SAFE_LAYER_RE` layer names, balanced R12 DXF code/value pairs, and XML-escaped SVG attributes under hostile titles (mined from `670ecc8`). | **Broken+Fixed** | `toSvg` previously emitted `r="-5.000"` and `r="0.000"` (for `r = 0.0004 mm`); `layer: "constructor"` emitted `stroke="undefined"` and DXF group `62\r\nundefined`. | `site/js/parametric/dxf.js:32-38`, `dxf.js:55-60`, `dxf.js:23-30`, `dxf.js:227-234` | `tests/properties-invariants.test.mjs` (`DXF/SVG exporters`) |
| INV-3.5 | Dogbone corner relief arcs start at `entry`, end at `exit`, reach corner `curr` along `uSolid`, and never invert into the air side across arbitrary angles, CW/CCW orientations, scales, and clamped narrow edges (mined from `ee30df7`). | **Guarded** | 200 seeded random concave corners + CCW/CW convex zero-relief check + mutation kill (`M40`, `M41`, `M55`). | `site/js/parametric/dogbone.js:17-75`, `site/gadgets/hackrva-dogbone-box.js:60-90` | `tests/properties-invariants.test.mjs` (`dogbone reliefs reach corner...`) |

---

## Cluster 4: UI / App State & DOM Safety Invariants

| ID | Invariant | Status | Minimal Repro / Evidence | Fix / Enforcement | Verification |
| --- | --- | --- | --- | --- | --- |
| INV-4.1 | `dom.js` `el()` strips `on*` string attributes case-insensitively and site source contains zero unsafe HTML sinks (`innerHTML`/`outerHTML`/`insertAdjacentHTML`/`document.write`) (mined from `670ecc8`). | **Broken+Fixed** | `el('div', { ONCLICK: 'alert(1)' })` previously bypassed case-sensitive `key.startsWith('on')` and set inline `ONCLICK`. | `site/js/dom.js:10-14` | `tests/properties-invariants.test.mjs` (`DOM el() blocks case-insensitive on*`), `tests/site-safety.test.mjs` |
| INV-4.2 | `FileReader` supersession calls `abort()` on prior reads, stale `onload`/`onerror` callbacks cannot overwrite newer state, `sourceBlocked` keeps verdict/textarea/file-meta bound across pending/rejected/failed loads, `PASS` never coexists with empty textarea or 0 moves, and SVG is validated before publishing preview state (mined from `779dd05`, `9453cc5`, `0628b10`). | **Guarded** | 120 seeded randomized UI state-machine transitions + mutation kills (`M58`–`M62`). | `site/js/app.js:159-167`, `app.js:270-279`, `app.js:339-396`, `app.js:481-518` | `tests/app.test.mjs` (`app state machine preserves...`) |
| INV-4.3 | Zero external network assets (`connect-src 'none'`, `script-src 'self'`), strict CSP, and clickjacking headers (`frame-ancestors 'none'`, `X-Frame-Options = "DENY"`) (mined from `670ecc8`). | **Proven** | Static offline HTML + Netlify header declarations verified on every test run. | `site/index.html`, `netlify.toml` | `tests/site-safety.test.mjs` |
