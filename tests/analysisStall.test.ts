import assert from "node:assert/strict";
import test, { afterEach, beforeEach } from "node:test";
import Anthropic from "@anthropic-ai/sdk";
import { claudeCallDeadlineMs, complete, LlmCallTimeoutError, setAnthropicClientForTests } from "../src/server/analysis/anthropic.js";
import { analysisFailureReason } from "../src/server/analysis/retryPolicy.js";
import {
  analysisBatchElapsed, analysisBatchFinished, analysisBatchStarted, analysisStall, analysisStallLimitMs,
  articleDone, articleStage, describeAnalysisInFlight, llmCallEnded, llmCallStarted, resetAnalysisWatchForTests,
} from "../src/server/analysis/analysisWatch.js";

const keys = ["ANTHROPIC_API_KEY", "LLM_BASE_URL", "LLM_API_KEY", "CLAUDE_CALL_TIMEOUT_MIN", "ANALYSIS_STALL_MINUTES"] as const;
const previous = Object.fromEntries(keys.map(k => [k, process.env[k]]));

beforeEach(() => {
  resetAnalysisWatchForTests();
  process.env.ANTHROPIC_API_KEY = "PRIVATE_KEY";
  delete process.env.LLM_BASE_URL;
  delete process.env.LLM_API_KEY;
  delete process.env.CLAUDE_CALL_TIMEOUT_MIN;
  delete process.env.ANALYSIS_STALL_MINUTES;
});
afterEach(() => {
  setAnthropicClientForTests(null);
  resetAnalysisWatchForTests();
  for (const key of keys) { if (previous[key] === undefined) delete process.env[key]; else process.env[key] = previous[key]; }
});

/** A stream that starts (message_start) and then never sends another byte until aborted. */
function neverEndingStream(signal: AbortSignal | null | undefined): Response {
  const start = `event: message_start\ndata: ${JSON.stringify({ type: "message_start", message: { id: "msg_1", type: "message",
    role: "assistant", model: "claude-haiku-5-5", content: [], stop_reason: null, stop_sequence: null,
    usage: { input_tokens: 10, output_tokens: 1 } } })}\n\n`;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(start));
      signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")), { once: true });
    },
  });
  return new Response(body, { status: 200, headers: { "content-type": "text/event-stream" } });
}

test("a Claude stream that never finishes is aborted at its deadline and fails as a transient error", async () => {
  process.env.CLAUDE_CALL_TIMEOUT_MIN = "0.002"; // 120ms
  let calls = 0;
  setAnthropicClientForTests(new Anthropic({
    apiKey: "PRIVATE_KEY", maxRetries: 2,
    fetch: async (_url: string | URL | Request, init?: RequestInit) => { calls++; return neverEndingStream(init?.signal); },
  }));
  const started = Date.now();
  await assert.rejects(
    complete({ model: "claude-haiku-5-5", system: "S", user: "U", usage: { stage: "filter", articleId: 42 } }),
    (error: unknown) => {
      assert.ok(error instanceof LlmCallTimeoutError);
      assert.match((error as Error).message, /timeout/);
      // Retried later, held after 3 — never an account-wide pause or a silent success.
      assert.equal(analysisFailureReason(error), "transient");
      return true;
    },
  );
  assert.ok(Date.now() - started < 5_000, "the deadline, not the test runner, ended the call");
  assert.equal(calls, 1, "an abort is not retried inside the SDK");
  // The watchdog registry no longer lists the call.
  assert.equal(describeAnalysisInFlight(), "진행 중으로 기록된 글·호출 없음(대기 지점 불명)");
});

test("per-call deadline scales with the output cap and stays far above normal generation time", () => {
  assert.equal(claudeCallDeadlineMs(16_000), 10 * 60_000 + 16_000 * 50); // ≈23분
  assert.equal(claudeCallDeadlineMs(64_000), 10 * 60_000 + 64_000 * 50); // ≈63분
  process.env.CLAUDE_CALL_TIMEOUT_MIN = "90";
  assert.equal(claudeCallDeadlineMs(16_000), 90 * 60_000);
  process.env.CLAUDE_CALL_TIMEOUT_MIN = "abc"; // malformed → formula
  assert.equal(claudeCallDeadlineMs(32_000), 10 * 60_000 + 32_000 * 50);
});

test("a batch with no finished article or call for the limit is reported as stalled, with what is in flight", () => {
  const t0 = 1_000_000;
  analysisBatchStarted(t0);
  articleStage(7, "준비(원문 보강·긴 글 읽기)", t0);
  const call = llmCallStarted({ model: "claude-haiku-5-5", stage: "whole_reading", articleId: 7 }, t0);
  assert.equal(analysisStall(t0 + 59 * 60_000), null);
  const stall = analysisStall(t0 + 61 * 60_000);
  assert.ok(stall);
  assert.equal(Math.round(stall.idleMs / 60_000), 61);
  assert.match(stall.detail, /글 #7 준비\(원문 보강·긴 글 읽기\)\(61분째\)/);
  assert.match(stall.detail, /claude-haiku-5-5 whole_reading 글 #7 호출\(61분째\)/);
  // Any finished call is progress: the timer restarts.
  llmCallEnded(call, t0 + 50 * 60_000);
  assert.equal(analysisStall(t0 + 61 * 60_000), null);
  articleDone(7, t0 + 100 * 60_000);
  assert.equal(analysisStall(t0 + 150 * 60_000), null);
  assert.ok(analysisStall(t0 + 161 * 60_000));
  assert.equal(analysisBatchElapsed(t0 + 161 * 60_000)?.runningMs, 161 * 60_000);
  // Nothing is reported once the batch has finished.
  analysisBatchFinished();
  assert.equal(analysisStall(t0 + 500 * 60_000), null);
  assert.equal(analysisBatchElapsed(), null);
});

test("stall limit: default 60분, floor 15분, 0 disables the watchdog", () => {
  assert.equal(analysisStallLimitMs(), 60 * 60_000);
  process.env.ANALYSIS_STALL_MINUTES = "5";
  assert.equal(analysisStallLimitMs(), 15 * 60_000);
  process.env.ANALYSIS_STALL_MINUTES = "120";
  assert.equal(analysisStallLimitMs(), 120 * 60_000);
  process.env.ANALYSIS_STALL_MINUTES = "0";
  assert.equal(analysisStallLimitMs(), 0);
  analysisBatchStarted(0);
  assert.equal(analysisStall(10 * 24 * 3600_000), null);
});
