import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';

import { TOOL_NAMES } from '../shared/protocol.mjs';
import {
  makeShortTmpEnv,
  connectMockExtension,
  autoRespond,
  startSession,
  teardownCtx,
  percentile,
} from './helpers/mcp-harness.mjs';

/**
 * Latency / throughput budgets for the local MCP stdio -> Unix socket -> Bridge -> WS -> mock extension path.
 * Budgets are intentionally generous relative to typical numbers (~1-3ms p50 on Apple Silicon) so they catch
 * real regressions (e.g. Nagle delays, O(n^2) buffering) without flaking on busy CI machines.
 */
const BUDGET = Object.freeze({
  rttP50Ms: 15,
  rttP95Ms: 50,
  screenshot2MiBMaxMs: 400,
});

test('perf: MCP -> bridge -> extension round-trip latency, 2 MiB screenshot throughput, chrome_batch vs sequential', async (t) => {
  const ctx = makeShortTmpEnv('perf');
  let session = null;
  let ext = null;
  try {
    session = await startSession(ctx);
    ext = await connectMockExtension(session.port, ctx.token);
    const ack = await ext.nextJson();
    assert.equal(ack.type, 'hello_ack');

    const screenshotBytes = crypto.randomBytes(2 * 1024 * 1024);
    const screenshotB64 = screenshotBytes.toString('base64');

    autoRespond(ext, (req) => {
      switch (req.action) {
        case TOOL_NAMES.SCREENSHOT:
          return {
            ok: true,
            data: { base64: screenshotB64, mimeType: 'image/jpeg', tabId: 1, width: 1440, height: 900, devicePixelRatio: 2, fullPage: false, method: 'captureVisibleTab' },
          };
        case TOOL_NAMES.BATCH: {
          const steps = Array.isArray(req.params?.steps) ? req.params.steps : [];
          return {
            ok: true,
            data: {
              tabId: 1,
              completed: steps.length,
              total: steps.length,
              stoppedEarly: false,
              results: steps.map((s, i) => ({ index: i, action: s.action, ok: true, data: { i } })),
            },
          };
        }
        default:
          return { ok: true, data: { tabs: [{ tabId: 1, title: 'Bench', url: 'https://example.com' }] } };
      }
    });

    // --- 1. Round-trip latency (50 sequential calls after 5 warm-ups; best of up to 3 rounds to absorb CI contention) ---
    for (let i = 0; i < 5; i++) {
      await session.mcp.callTool(TOOL_NAMES.TABS_LIST, {});
    }
    let p50 = Infinity;
    let p95 = Infinity;
    let maxRtt = Infinity;
    for (let round = 0; round < 3; round++) {
      const samples = [];
      for (let i = 0; i < 50; i++) {
        const t0 = process.hrtime.bigint();
        const res = await session.mcp.callTool(TOOL_NAMES.TABS_LIST, {});
        samples.push(Number(process.hrtime.bigint() - t0) / 1e6);
        assert.equal(res.result.isError, undefined);
      }
      samples.sort((a, b) => a - b);
      const r50 = percentile(samples, 50);
      if (r50 < p50) {
        p50 = r50;
        p95 = percentile(samples, 95);
        maxRtt = samples[samples.length - 1];
      }
      if (p50 < BUDGET.rttP50Ms && p95 < BUDGET.rttP95Ms) break;
    }
    t.diagnostic(`round-trip latency over 50 calls (best round): p50=${p50.toFixed(2)}ms p95=${p95.toFixed(2)}ms max=${maxRtt.toFixed(2)}ms`);
    assert.ok(p50 < BUDGET.rttP50Ms, `p50 ${p50.toFixed(2)}ms exceeds ${BUDGET.rttP50Ms}ms budget`);
    assert.ok(p95 < BUDGET.rttP95Ms, `p95 ${p95.toFixed(2)}ms exceeds ${BUDGET.rttP95Ms}ms budget`);

    // --- 2. 2 MiB screenshot transfer (raw bytes; ~2.8 MB base64 over WS + IPC + MCP stdio) ---
    let shotMedian = Infinity;
    let shotWorst = Infinity;
    for (let round = 0; round < 3; round++) {
      const shotTimes = [];
      for (let i = 0; i < 5; i++) {
        const t0 = process.hrtime.bigint();
        const res = await session.mcp.callTool(TOOL_NAMES.SCREENSHOT, {}, 15_000);
        shotTimes.push(Number(process.hrtime.bigint() - t0) / 1e6);
        assert.equal(res.result.isError, undefined);
        assert.equal(res.result.content[0].type, 'image');
        assert.equal(res.result.content[0].mimeType, 'image/jpeg');
        assert.equal(res.result.content[0].data.length, screenshotB64.length);
        if (round === 0 && i === 0) {
          assert.equal(res.result.content[0].data, screenshotB64, 'screenshot payload must round-trip byte-identically');
        }
      }
      shotTimes.sort((a, b) => a - b);
      const med = percentile(shotTimes, 50);
      if (med < shotMedian) {
        shotMedian = med;
        shotWorst = shotTimes[shotTimes.length - 1];
      }
      if (shotMedian < BUDGET.screenshot2MiBMaxMs) break;
    }
    const mbps = (screenshotB64.length / (1024 * 1024)) / (shotMedian / 1000);
    t.diagnostic(`2 MiB screenshot round-trip (best round): median=${shotMedian.toFixed(1)}ms worst=${shotWorst.toFixed(1)}ms (~${mbps.toFixed(0)} MiB/s base64)`);
    assert.ok(shotMedian < BUDGET.screenshot2MiBMaxMs, `2 MiB screenshot median ${shotMedian.toFixed(1)}ms exceeds ${BUDGET.screenshot2MiBMaxMs}ms budget`);

    // --- 3. chrome_batch (10 steps, 1 call) vs 10 sequential calls ---
    const steps = Array.from({ length: 10 }, (_, i) =>
      i % 2 === 0
        ? { action: TOOL_NAMES.CLICK, params: { ref: `ref_${i + 1}` } }
        : { action: TOOL_NAMES.WAIT, params: { ms: 50 } }
    );
    const seqTimes = [];
    const batchTimes = [];
    for (let round = 0; round < 5; round++) {
      let t0 = process.hrtime.bigint();
      for (const s of steps) {
        const r = await session.mcp.callTool(s.action, s.params);
        assert.equal(r.result.isError, undefined);
      }
      seqTimes.push(Number(process.hrtime.bigint() - t0) / 1e6);

      t0 = process.hrtime.bigint();
      const br = await session.mcp.callTool(TOOL_NAMES.BATCH, { steps });
      batchTimes.push(Number(process.hrtime.bigint() - t0) / 1e6);
      assert.equal(br.result.isError, undefined, `chrome_batch failed: ${br.result.content?.[0]?.text}`);
      const parsed = JSON.parse(br.result.content[0].text);
      assert.equal(parsed.results.length, 10);
    }
    seqTimes.sort((a, b) => a - b);
    batchTimes.sort((a, b) => a - b);
    const seqMed = percentile(seqTimes, 50);
    const batchMed = percentile(batchTimes, 50);
    t.diagnostic(`10 sequential calls: median=${seqMed.toFixed(2)}ms; chrome_batch(10): median=${batchMed.toFixed(2)}ms; speedup=${(seqMed / batchMed).toFixed(1)}x`);
    assert.ok(batchMed < seqMed, `chrome_batch (${batchMed.toFixed(2)}ms) should beat 10 sequential calls (${seqMed.toFixed(2)}ms)`);

    assert.deepEqual(session.mcp.stdoutInvalidLines, [], 'stdout must remain pure JSON-RPC under load');
  } finally {
    if (ext) ext.destroy();
    if (session) await session.mcp.close();
    const cleanup = await teardownCtx(ctx, session?.bridgePid);
    assert.equal(cleanup.exitInfo?.killed ?? false, false, 'bridge must exit promptly on SIGTERM');
  }
});
