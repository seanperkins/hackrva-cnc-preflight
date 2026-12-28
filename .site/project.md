---
schemaVersion: 1
slug: hackrva-cnc-preflight
title: HackRVA CNC Pre-Flight
tagline: "Browser-based G-code safety checks and DXF/SVG shop jig templates for HackRVA's CNCs."
why: I built this for the CNC routers at HackRVA in Richmond, to catch G-code problems before a job reaches the machine and to generate common shop jigs from a few dimensions. It is a static page with no network requests, so a member's G-code never leaves the browser.
kind: making
tags: ["cnc", "gcode", "javascript"]
launched: 2026-12-21
links:
  repo: https://github.com/seanperkins/hackrva-cnc-preflight
palette:
  source: "site/style.css (light and dark tokens taken verbatim)"
  light: { ground: "#eef2f6", surface: "#ffffff", ink: "#0f172a", muted: "#475569", rule: "#cbd5e1", accent: "#0f766e" }
  dark: { ground: "#0b1016", surface: "#121a24", ink: "#e5edf5", muted: "#93a4b8", rule: "#263447", accent: "#2dd4bf" }
facts:
  platform: ["web"]
  tech: ["JavaScript", "G-code", "DXF", "SVG"]
  builtWith: Vanilla JavaScript, HTML and CSS with no build step
---

- Lints G-code against editable profiles for an Avid CNC PRO6096 (Mach4) and an X-Carve (GRBL), with line numbers, fix guidance and click-to-highlight XY and Z views.
- Generates DXF R12 and 1:1 SVG files with cut lists for five templates, including a bench dog grid, a router bit tray and a dogbone finger-joint box.
- Ships three matching LoftLine JavaScript Gadgets for the bench dog grid, bit tray and dogbone box.
- Has zero external dependencies, and a `connect-src 'none'` content security policy blocks network requests.
