import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PNG } from 'pngjs';
import { sliceTall, pngDims, trimWhitespace } from '../src/mermaid.js';
import { forcedDims, mermaidOpts } from '../src/renderer/mermaid.js';
import { parseMarkdown } from '../src/parser/markdown.js';
import { convert } from '../src/index.js';
import JSZip from 'jszip';

async function documentXml(buffer) {
  const zip = await JSZip.loadAsync(buffer);
  return zip.file('word/document.xml').async('string');
}

const MMD = '```mermaid\ngraph LR\nA-->B\n```';
const mermaidBlock = md => parseMarkdown(md).find(b => b.type === 'codeblock' && b.lang === 'mermaid');

function makePng(w, h) {
  const png = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) {
    const white = y % 250 < 5;            // periodic white rows to snap cuts onto
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      const v = white ? 255 : 120;
      png.data[i] = v; png.data[i + 1] = v; png.data[i + 2] = v; png.data[i + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

test('sliceTall: returns null when image is not taller than a band', () => {
  const buf = makePng(100, 200);
  assert.equal(sliceTall(buf, 100, 200, 300), null);
});

test('sliceTall: slices a tall PNG into bands covering the full height', () => {
  const buf = makePng(200, 1000);
  const bands = sliceTall(buf, 200, 1000, 300);
  assert.ok(Array.isArray(bands));
  assert.ok(bands.length >= 4);
  assert.equal(bands.reduce((a, b) => a + b.srcH, 0), 1000);
  // every band is a valid PNG and no taller than the band limit
  for (const b of bands) {
    assert.ok(Buffer.isBuffer(b.buf) && b.buf[0] === 0x89 && b.buf[1] === 0x50);
    assert.ok(b.srcH <= 300);
    assert.deepEqual(pngDims(b.buf), { w: 200, h: b.srcH });
  }
});

test('sliceTall: returns null on undecodable buffer', () => {
  assert.equal(sliceTall(Buffer.from('not a png'), 10, 9999, 100), null);
});

// White canvas with a dark content rectangle inset by `m` on every side.
function makeBordered(W, H, m) {
  const png = new PNG({ width: W, height: H });
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      const content = x >= m && x < W - m && y >= m && y < H - m;
      const v = content ? 80 : 255;
      png.data[i] = v; png.data[i + 1] = v; png.data[i + 2] = v; png.data[i + 3] = 255;
    }
  }
  return PNG.sync.write(png);
}

test('trimWhitespace: crops the white margin down to the content (with pad)', () => {
  const buf = makeBordered(200, 100, 40);   // content box is 120×20, inset 40px all round
  const t = trimWhitespace(buf, 6);
  assert.ok(t);
  assert.equal(t.w, 120 + 12);              // content + pad on both sides
  assert.equal(t.h, 20 + 12);
  assert.deepEqual(pngDims(t.buf), { w: t.w, h: t.h });
});

test('trimWhitespace: a pad that swallows the whole margin yields no trim (null)', () => {
  const buf = makeBordered(200, 100, 40);
  // pad far exceeds the margin → crop clamps back to the full image → nothing gained.
  assert.equal(trimWhitespace(buf, 1000), null);
});

test('trimWhitespace: returns null when there is nothing to trim', () => {
  const buf = makeBordered(120, 40, 0);     // content fills the whole canvas
  assert.equal(trimWhitespace(buf, 0), null);
});

test('trimWhitespace: returns null on an all-white image and on a bad buffer', () => {
  const white = makeBordered(50, 50, 25);   // inset 25 on a 50px canvas → no content pixels
  assert.equal(trimWhitespace(white), null);
  assert.equal(trimWhitespace(Buffer.from('not a png')), null);
});

test('@mermaid directive: opts attach to the mermaid block that follows', () => {
  const b = mermaidBlock(`<!-- @mermaid width=400 height=300 -->\n${MMD}`);
  assert.deepEqual(b.opts, { width: '400', height: '300' });
});

test('@mermaid directive: blank lines between directive and block are allowed', () => {
  const b = mermaidBlock(`<!-- @mermaid width=400 -->\n\n\n${MMD}`);
  assert.equal(b.opts.width, '400');
});

test('@mermaid directive: any other block in between orphans the directive', () => {
  const b = mermaidBlock(`<!-- @mermaid width=400 -->\n\nsome paragraph\n\n${MMD}`);
  assert.equal(b.opts, undefined);
});

test('forcedDims: both dims are used exactly', () => {
  assert.deepEqual(forcedDims(200, 100, 400, 300), { w: 400, h: 300 });
});

test('forcedDims: width-only preserves aspect ratio', () => {
  assert.deepEqual(forcedDims(200, 100, 400, null), { w: 400, h: 200 });
});

test('forcedDims: height-only preserves aspect ratio', () => {
  assert.deepEqual(forcedDims(200, 100, null, 400), { w: 800, h: 400 });
});

test('mermaidOpts: parses width/height as px ints', () => {
  const warnings = [];
  assert.deepEqual(mermaidOpts({ width: '400', height: '300' }, warnings), { forceW: 400, forceH: 300, fitPage: false });
  assert.equal(warnings.length, 0);
});

test('mermaidOpts: warns on an unknown option and a non-integer value', () => {
  const warnings = [];
  const { forceW, forceH } = mermaidOpts({ width: 'big', depth: '3' }, warnings);
  assert.equal(forceW, null);
  assert.equal(forceH, null);
  assert.equal(warnings.filter(w => w.type === 'mermaid').length, 2);
});

test('mermaidOpts: fit=page is accepted, any other fit value warns', () => {
  const warnings = [];
  assert.equal(mermaidOpts({ fit: 'page' }, warnings).fitPage, true);
  assert.equal(warnings.length, 0);
  assert.equal(mermaidOpts({ fit: 'width' }, warnings).fitPage, false);
  assert.match(warnings[0].message, /invalid @mermaid fit="width"/);
});

test('parseMarkdown: @mermaid fit=page reaches the mermaid block', () => {
  assert.deepEqual(mermaidBlock(`<!-- @mermaid fit=page -->\n${MMD}`).opts, { fit: 'page' });
});

// A 40-node vertical chain is far taller than an A4 text area even at the min-font floor.
const TALL = '```mermaid\nflowchart TD\n' + Array.from({ length: 40 }, (_, i) => `  N${i} --> N${i + 1}`).join('\n') + '\n```';
const imageHeightsCm = xml => [...xml.matchAll(/<wp:extent cx="\d+" cy="(\d+)"/g)].map(m => Number(m[1]) / 360000);

test('convert: a diagram still taller than the page warns, and fit=page shrinks it onto one page', async t => {
  const plain = await convert(TALL);
  if (plain.warnings.some(w => /render|mmdc|failed/i.test(w.message) && w.type === 'mermaid' && !/tall/.test(w.message)))
    return t.skip('mermaid renderer unavailable');
  const tall = plain.warnings.filter(w => w.type === 'mermaid');
  assert.equal(tall.length, 1);
  assert.match(tall[0].message, /taller than the 25\.7 cm page text area/);
  assert.match(tall[0].message, /fit=page/);
  assert.ok(imageHeightsCm(await documentXml(plain.buffer))[0] > 25.7);

  const fitted = await convert(`<!-- @mermaid fit=page -->\n${TALL}`);
  assert.equal(fitted.warnings.filter(w => w.type === 'mermaid').length, 0);
  assert.ok(imageHeightsCm(await documentXml(fitted.buffer))[0] <= 25.7);
});
