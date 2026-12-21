import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const ROOT = path.resolve(import.meta.dirname, '..');
const SITE = path.join(ROOT, 'site');

function walkFiles(dir) {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walkFiles(full));
    else out.push(full);
  }
  return out;
}

test('site/ contains ZERO innerHTML / outerHTML / insertAdjacentHTML / document.write', () => {
  const files = walkFiles(SITE).filter((f) => /\.(js|mjs|html)$/i.test(f));
  const forbidden = /\b(innerHTML|outerHTML|insertAdjacentHTML|document\.write)\b/;
  for (const file of files) {
    const content = fs.readFileSync(file, 'utf8');
    const match = content.match(forbidden);
    assert.equal(match, null, `${path.relative(ROOT, file)} contains forbidden DOM sink "${match?.[0]}"`);
  }
});

test('site/index.html declares strict offline CSP and zero external assets', () => {
  const html = fs.readFileSync(path.join(SITE, 'index.html'), 'utf8');
  assert.match(html, /http-equiv="Content-Security-Policy"/);
  assert.match(html, /connect-src 'none'/);
  assert.match(html, /script-src 'self'/);
  assert.ok(!/<script[^>]+src="https?:/i.test(html), 'external script found');
  assert.ok(!/<link[^>]+href="https?:/i.test(html), 'external stylesheet found');
});

test('all JS files pass Node syntax check', () => {
  const jsFiles = [
    ...walkFiles(SITE).filter((f) => f.endsWith('.js')),
    ...walkFiles(path.join(ROOT, 'loftline-gadgets')).filter((f) => f.endsWith('.js')),
    ...walkFiles(path.join(ROOT, 'tests')).filter((f) => f.endsWith('.mjs')),
  ];
  for (const file of jsFiles) {
    execFileSync(process.execPath, ['--check', file]);
  }
});

test('site/gadgets mirrors loftline-gadgets byte-for-byte', () => {
  const srcDir = path.join(ROOT, 'loftline-gadgets');
  const mirrorDir = path.join(SITE, 'gadgets');
  const files = fs.readdirSync(srcDir).filter((f) => f.endsWith('.js'));
  assert.equal(files.length, 3);
  for (const f of files) {
    assert.equal(
      fs.readFileSync(path.join(mirrorDir, f), 'utf8'),
      fs.readFileSync(path.join(srcDir, f), 'utf8'),
      `site/gadgets/${f} drifted from loftline-gadgets/${f}`,
    );
  }
});
