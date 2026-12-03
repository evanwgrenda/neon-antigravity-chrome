import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { NdjsonLineParser } from '../server/ndjson.mjs';

function collect(opts = {}) {
  const lines = [];
  let overflows = 0;
  const parser = new NdjsonLineParser({ onLine: (l) => lines.push(l), onOverflow: () => overflows++, ...opts });
  return { parser, lines, overflowCount: () => overflows };
}

test('NdjsonLineParser: single chunk, multiple lines per chunk, CRLF, blank lines', () => {
  const { parser, lines } = collect();
  parser.push(Buffer.from('{"a":1}\n{"b":2}\r\n\n  \n{"c":3}\n'));
  assert.deepEqual(lines, ['{"a":1}', '{"b":2}', '{"c":3}']);
});

test('NdjsonLineParser: lines split across many chunks (incl. byte-by-byte) and multibyte UTF-8 split mid-codepoint', () => {
  const payload = JSON.stringify({ text: 'héllo — 世界 🚀', n: 42 });
  const buf = Buffer.from(`${payload}\n${payload}\n`, 'utf8');

  // Byte-by-byte feeding splits every multi-byte codepoint
  const a = collect();
  for (let i = 0; i < buf.length; i++) a.parser.push(buf.subarray(i, i + 1));
  assert.deepEqual(a.lines, [payload, payload]);
  assert.equal(JSON.parse(a.lines[0]).text, 'héllo — 世界 🚀');

  // String chunks are accepted too
  const b = collect();
  b.parser.push(payload.slice(0, 5));
  b.parser.push(`${payload.slice(5)}\n`);
  assert.deepEqual(b.lines, [payload]);
});

test('NdjsonLineParser: 3 MB line in 8 KB chunks is linear-time and byte-exact', () => {
  const big = JSON.stringify({ base64: crypto.randomBytes(2 * 1024 * 1024).toString('base64') });
  const buf = Buffer.from(`${big}\n{"after":true}\n`, 'utf8');
  const { parser, lines } = collect();
  const t0 = process.hrtime.bigint();
  for (let off = 0; off < buf.length; off += 8192) parser.push(buf.subarray(off, off + 8192));
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  assert.equal(lines.length, 2);
  assert.equal(lines[0], big);
  assert.equal(lines[1], '{"after":true}');
  assert.ok(ms < 250, `parsing ~2.8MB in 8KB chunks took ${ms.toFixed(1)}ms (expected linear-time, < 250ms)`);
});

test('NdjsonLineParser: maxLineBytes overflow resets state, reports, and recovers for subsequent lines', () => {
  const { parser, lines, overflowCount } = collect({ maxLineBytes: 1024 });
  assert.equal(parser.push(Buffer.alloc(800, 0x61)), true);
  assert.equal(parser.push(Buffer.alloc(800, 0x61)), false, 'unterminated line over limit must overflow');
  assert.equal(overflowCount(), 1);
  // Single-chunk oversize line also overflows
  assert.equal(parser.push(Buffer.from(`${'b'.repeat(2000)}\n`)), false);
  assert.equal(overflowCount(), 2);
  // Parser keeps working after reset
  parser.push(Buffer.from('{"ok":true}\n'));
  assert.deepEqual(lines, ['{"ok":true}']);
});
