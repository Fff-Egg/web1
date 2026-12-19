import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import { mapStage, mapTokenBudget, CLAUDE_MAP_MAX_TOKENS } from "../src/server/digest/digest.js";
import { newModelTrace } from "../src/server/digest/modelPipeline.js";
import { LlmOutputLimitError } from "../src/server/analysis/llmErrors.js";
import { LlmProviderError } from "../src/server/analysis/providerError.js";
import { digestCleanupGate } from "../src/server/digest/modelPipeline.js";
import type { CompleteOpts } from "../src/server/analysis/anthropic.js";

const keys = ["ANTHROPIC_API_KEY", "LLM_BASE_URL", "LLM_API_KEY", "LLM_MODEL", "DIGEST_MAP_TOKENS", "DIGEST_MAP_RETRY_TOKENS"] as const;
const previous = Object.fromEntries(keys.map(k => [k, process.env[k]]));
beforeEach(() => {
  for (const k of keys) delete process.env[k];
  process.env.ANTHROPIC_API_KEY = "test-only";
  // The stale DeepSeek-era value that produced 16K for both the call and its retry.
  process.env.DIGEST_MAP_TOKENS = "8000";
});
afterEach(() => { for (const k of keys) { if (previous[k] === undefined) delete process.env[k]; else process.env[k] = previous[k]; } });

const MODEL = "claude-sonnet-5-5";
type Rows = Parameters<typeof mapStage>[0];
const rows = (n: number): Rows => Array.from({ length: n }, (_, i) => ({
  id: i + 1, title: `글${i + 1}`, body: `본문 ${i + 1}`, source: "출처", summary: `[신뢰 보도] 요약 ${i + 1}`,
})) as Rows;
const batchSize = (call: CompleteOpts) => Number(/이 묶음 (\d+)건/.exec(call.user)![1]);
const itemNumbers = (call: CompleteOpts) => [...call.user.matchAll(/^\[(\d+)\] 제목/gm)].map(m => Number(m[1]));
const cutOff = () => new LlmOutputLimitError("LLM 응답 잘림 (finish_reason=length stop_reason=max_tokens tokens(output=16000) max_tokens=16000)");
const summarize = (call: CompleteOpts) => itemNumbers(call).map(n => `- [${n}] [신뢰 보도] 정리 ${n}`).join("\n");

test("Claude map batches get a 32K ceiling even when DIGEST_MAP_TOKENS is a DeepSeek-era 8000", async () => {
  const seen: number[] = [];
  await mapStage(rows(3), [[0, 1, 2]], MODEL, newModelTrace(MODEL, "claude-opus-5-5"), undefined, "low",
    async call => { seen.push(call.maxTokens!); return summarize(call); });
  assert.deepEqual(seen, [CLAUDE_MAP_MAX_TOKENS]);
  assert.equal(mapTokenBudget(MODEL, undefined, true), CLAUDE_MAP_MAX_TOKENS * 2);
  // DeepSeek keeps its configured budget.
  process.env.LLM_BASE_URL = "https://api.deepseek.com"; process.env.LLM_API_KEY = "x";
  assert.equal(mapTokenBudget("deepseek-flash", "disabled"), 8000);
});

test("a cut-off batch is split in half instead of resending the same input, and nothing is lost", async () => {
  const sizes: number[] = [];
  const trace = newModelTrace(MODEL, "claude-opus-5-5");
  const [text] = await mapStage(rows(4), [[0, 1, 2, 3]], MODEL, trace, undefined, "low", async call => {
    sizes.push(batchSize(call));
    if (batchSize(call) > 2) throw cutOff();
    return summarize(call);
  });
  assert.deepEqual(sizes, [4, 2, 2], "no same-input retry; two halves, one after the other");
  for (const n of [1, 2, 3, 4]) assert.match(text, new RegExp(`\\[${n}\\] \\[신뢰 보도\\] 정리 ${n}`));
  assert.ok(text.indexOf("[1]") < text.indexOf("[4]"), "feed order is kept");
  const map = trace.stages.map;
  assert.equal(map.failures, 0, "a recovered batch is not an exhausted unit (07시 정리 gate stays open)");
  assert.equal(map.errors.length, 1);
  assert.equal(map.errors[0].resolution, "split");
  assert.equal(map.errors[0].kind, "token_limit");
});

test("only the sub-batch that still fails becomes a placeholder; a lone article retries once at 64K", async () => {
  const trace = newModelTrace(MODEL, "claude-opus-5-5");
  const loneTokens: number[] = [];
  const parts = await mapStage(rows(3), [[0, 1, 2]], MODEL, trace, undefined, "low", async call => {
    if (batchSize(call) > 1 && itemNumbers(call).includes(1)) throw cutOff();
    if (itemNumbers(call).includes(1)) { loneTokens.push(call.maxTokens!); throw cutOff(); }
    return summarize(call);
  });
  // [1,2,3] → [1,2] + [3] → [1] + [2] ; [1] cannot split → same-model retry with the larger cap → placeholder.
  assert.deepEqual(loneTokens, [CLAUDE_MAP_MAX_TOKENS, CLAUDE_MAP_MAX_TOKENS * 2]);
  assert.match(parts[0], /번호 \[1\] — 이 번호들은 인용하지 마세요/);
  assert.match(parts[0], /\[2\] \[신뢰 보도\] 정리 2/);
  assert.match(parts[0], /\[3\] \[신뢰 보도\] 정리 3/);
  assert.equal(trace.stages.map.failures, 1);
});

test("splitting spend is bounded per batch: an always-truncating batch costs at most 7 calls at 32K", async () => {
  const caps: number[] = [];
  const trace = newModelTrace(MODEL, "claude-opus-5-5");
  await assert.rejects(mapStage(rows(16), [Array.from({ length: 16 }, (_, i) => i)], MODEL,
    trace, undefined, "low", async call => { caps.push(call.maxTokens!); throw cutOff(); }),
  /1단계 요약이 전부 실패/);
  // 16 → 8a → 4a → (2a, 2b) uses the 3-split budget; 4b and 8b are then not split, and
  // multi-article units are never resent at 64K: 16, 8a, 4a, 2a, 2b, 4b, 8b.
  assert.equal(caps.length, 7);
  assert.ok(caps.every(cap => cap === CLAUDE_MAP_MAX_TOKENS), "no 64K resend of a multi-article batch");
  assert.equal(trace.stages.map.failures, 4, "each lost sub-batch is one exhausted unit");
});

test("a transient failure whose retry then hits the cap is split and not counted as lost", async () => {
  const sizes: number[] = [];
  const trace = newModelTrace(MODEL, "claude-opus-5-5");
  trace.stages.final.used.push(trace.stages.final.planned); // final succeeded, to read the gate
  const [text] = await mapStage(rows(4), [[0, 1, 2, 3]], MODEL, trace, undefined, "low", async call => {
    sizes.push(batchSize(call));
    if (sizes.length === 1) throw new LlmProviderError(529, { category: "overloaded", param: null });
    if (batchSize(call) > 2) throw cutOff();
    return summarize(call);
  });
  assert.deepEqual(sizes, [4, 4, 2, 2]);
  for (const n of [1, 2, 3, 4]) assert.match(text, new RegExp(`\\[${n}\\] \\[신뢰 보도\\] 정리 ${n}`));
  const map = trace.stages.map;
  assert.equal(map.failures, 0);
  assert.deepEqual(map.errors.map(e => [e.phase, e.kind, e.resolution ?? null]),
    [["initial", "provider_5xx", null], ["retry", "token_limit", "split"]]);
  assert.deepEqual(digestCleanupGate(trace), { eligible: true, reason: "primary_final_success" });
});

test("a malformed DIGEST_MAP_TOKENS cannot drop Claude back to the 16K cap", () => {
  for (const value of ["8k", "8,000", "abc", ""]) {
    process.env.DIGEST_MAP_TOKENS = value;
    assert.equal(mapTokenBudget(MODEL, undefined), CLAUDE_MAP_MAX_TOKENS, value);
    assert.equal(mapTokenBudget(MODEL, undefined, true), CLAUDE_MAP_MAX_TOKENS * 2, value);
  }
});

test("transient errors keep the single same-input retry (no split)", async () => {
  const sizes: number[] = [];
  let first = true;
  const [text] = await mapStage(rows(3), [[0, 1, 2]], MODEL, newModelTrace(MODEL, "claude-opus-5-5"), undefined, "low", async call => {
    sizes.push(batchSize(call));
    if (first) { first = false; throw new Error("LLM API 529: provider request failed (overloaded)"); }
    return summarize(call);
  });
  assert.deepEqual(sizes, [3, 3]);
  assert.match(text, /\[3\] \[신뢰 보도\] 정리 3/);
});
