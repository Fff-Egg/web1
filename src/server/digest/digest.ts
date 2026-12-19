import { and, or, gte, lt, lte, ne, eq, desc, isNull, inArray, sql } from "drizzle-orm";
import { db, hasDb } from "../db/client.js";
import { analyses, articles, sources, digests } from "../db/schema.js";
import type { AnalysisConfig } from "../db/schema.js";
import { thinkingTokenBudget } from "../../shared/deepseekModels.js";
import { mapStageEffort, readingStageEffort, readingStageModel, readingStageThinking } from "../../shared/llmModels.js";
import { settingsRepo } from "../repo/settings.js";
import { prepareStoredArticle } from "../repo/articleContent.js";
import { readWholeArticle } from "../analysis/fullReading.js";
import { withLlmUsageContext } from "../analysis/usageObservation.js";
import { reportDigestProgress, reportDigestSources } from "./progress.js";
import { resolveDigestSources } from "./digestSources.js";
import { shouldDeferAutomaticAnalysis, kstMinuteOfDay, ANALYSIS_PEAK_WINDOWS_KST } from "../analysis/schedule.js";
import {
  hasLLM,
  ANALYSIS_MODEL,
  FILTER_MODEL,
  claudeMaxTokens,
  complete,
  providerFor,
} from "../analysis/anthropic.js";
import {
  completeDigestStage,
  digestCleanupGate,
  digestFinalTokenBudget,
  digestThinkingMode,
  DIGEST_FINAL_THINKING_TOKEN_FLOOR,
  isOutputLimitFailure,
  newModelTrace,
  type CompleteFn,
  type DigestCleanupGate,
  type ModelTrace,
} from "./modelPipeline.js";

/** Today's date (YYYY-MM-DD) in KST. */
export function kstToday(): string {
  return new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Seoul" });
}

/** Current hour (0–23) in KST. */
export function kstHour(): number {
  return Number(
    new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Seoul", hour: "2-digit", hourCycle: "h23" }).format(new Date()),
  );
}

/** Add `days` to a KST date string (YYYY-MM-DD), returning a KST date string. */
function addDaysKst(date: string, days: number): string {
  const d = new Date(`${date}T12:00:00+09:00`); // noon: safely inside the day
  d.setTime(d.getTime() + days * 24 * 60 * 60 * 1000);
  return d.toLocaleDateString("en-CA", { timeZone: "Asia/Seoul" });
}

/** Digest day boundary hour (KST). A "date" D = the window [(D-1) HH:00, D HH:00). */
const DIGEST_HOUR = (): number => Number(process.env.DIGEST_HOUR ?? 7);

/** Exported for the manual-run guards (buttons refuse to run before their hour). */
export const digestHour = DIGEST_HOUR;

/**
 * Start of the day-window that currently contains "now" (the HH→HH window).
 * Telegram uses this as its Feed↔보관함 boundary: items show in the Feed while
 * their createdAt is ≥ this edge, then at the boundary hour the edge shifts
 * forward and the day's telegram drops out of the Feed into 보관함 — no mutation,
 * just the moving boundary (keeps telegram alive for digest `?article` links).
 */
export function currentWindowStart(): Date {
  const h = DIGEST_HOUR();
  const boundary = new Date(`${kstToday()}T${String(h).padStart(2, "0")}:00:00+09:00`);
  // Before today's boundary we're still in yesterday→today; after, the next window.
  return Date.now() < boundary.getTime()
    ? new Date(boundary.getTime() - 24 * 60 * 60 * 1000)
    : boundary;
}

/** Date label D of the window that currently contains "now" (window D ends at D HH:00). */
export function currentWindowDate(): string {
  return kstHour() < DIGEST_HOUR() ? kstToday() : addDaysKst(kstToday(), 1);
}

/** Midday digest hour (KST) — the second daily run, splitting the day window into
 *  two slots. Any valid hour except the boundary hour (which would empty a slot);
 *  may sit before OR after the boundary hour (e.g. boundary 07, midday 17). */
export function middayHour(): number {
  const h = Number(process.env.DIGEST_MIDDAY_HOUR ?? 17);
  const valid = Number.isFinite(h) && h >= 0 && h <= 23 && h !== DIGEST_HOUR();
  return valid ? h : DIGEST_HOUR() === 17 ? 14 : 17;
}

/**
 * [start, end) UTC instants for the KST date range [startDate, endDate].
 * Days run on the DIGEST_HOUR (default 07:00) boundary, so date D covers
 * [(D-1) HH:00, D HH:00) KST → e.g. (HH=07) "11일" = 10일 07시 ~ 11일 07시.
 */
export function kstRangeBounds(startDate: string, endDate: string): { start: Date; end: Date } {
  const h = String(DIGEST_HOUR()).padStart(2, "0");
  const start = new Date(new Date(`${startDate}T${h}:00:00+09:00`).getTime() - 24 * 60 * 60 * 1000);
  const end = new Date(`${endDate}T${h}:00:00+09:00`);
  return { start, end };
}

/** The two daily auto-digest runs split a day window [(D-1)H, D·H) at the midday
 *  hour M. Each digest is LABELED with its generation day (the day you read it):
 *  - 낮분 (midday, M시 생성): label X = the day the M o'clock run fires.
 *  - 아침분 (07시/boundary 생성, meta.slot='evening' for legacy compat): label D =
 *    the window-end day — which IS its generation day, since it fires at D H시.
 *  So a date tab shows [아침분: 어제 M시~오늘 H시] + [낮분: 오늘 H시~오늘 M시].
 *  No gap, no overlap across consecutive labels. */
export type DigestSlot = "midday" | "evening";

function kstAt(date: string, hour: number): Date {
  return new Date(`${date}T${String(hour).padStart(2, "0")}:00:00+09:00`);
}

export function slotBounds(date: string, slot: DigestSlot): { start: Date; end: Date } {
  const H = DIGEST_HOUR();
  const M = middayHour();
  if (slot === "midday") {
    // date = the 낮분's generation day X; its window ends at X M시 and starts at
    // the window boundary before it (same day if M≥H, else the previous day).
    const end = kstAt(date, M);
    const start = M < H ? kstAt(addDaysKst(date, -1), H) : kstAt(date, H);
    return { start, end };
  }
  // 아침분: date = window-end day D; covers [split, D H시).
  const day = kstRangeBounds(date, date);
  const dAtM = kstAt(date, M);
  const mid = M < H ? dAtM : new Date(dAtM.getTime() - 24 * 60 * 60 * 1000);
  return { start: mid, end: day.end };
}

/** 낮분 generation/label day for a window-end label D — the calendar day the M시
 *  split falls on (M≥H: the day before D; M<H: D itself). The ONE home for the
 *  subtle M-vs-H day shift (used by middayLabelDate + the boundary backfill). */
export function middayLabelFor(windowEndDate: string): string {
  return middayHour() < DIGEST_HOUR() ? windowEndDate : addDaysKst(windowEndDate, -1);
}

/** Generation/label day of the CURRENT window's 낮분. */
export function middayLabelDate(): string {
  return middayLabelFor(currentWindowDate());
}

/** 낮분 existence for generation-day X — also accepts the legacy label (X+1, the
 *  window-end date used before 낮분 moved to generation-day labeling), so old rows
 *  keep suppressing re-generation (boot catch-up / boundary backfill). */
export async function hasMiddayFor(date: string): Promise<boolean> {
  if (await hasAutoDigestFor(date, "midday")) return true;
  if (middayHour() >= DIGEST_HOUR() && (await hasAutoDigestFor(addDaysKst(date, 1), "midday"))) return true;
  return false;
}

/** True if an auto digest already exists for this KST date — optionally for one
 *  slot. Legacy auto digests (pre-slot) count as the 21시 (evening) run. */
interface AutoDigestState {
  exists: boolean;
  cleanupGate: DigestCleanupGate | null;
}

function cleanupGateFromMeta(meta: unknown): DigestCleanupGate {
  const m = meta as
    | { cleanupGate?: DigestCleanupGate; models?: ModelTrace }
    | null
    | undefined;
  if (m?.cleanupGate && typeof m.cleanupGate.eligible === "boolean") return m.cleanupGate;
  return digestCleanupGate(m?.models);
}

/** Latest safety state for an automatic slot.  If duplicate rows exist, one
 * verified primary-final success is sufficient because it covers the same slot. */
async function autoDigestState(date: string, slot?: DigestSlot): Promise<AutoDigestState> {
  if (!hasDb) return { exists: false, cleanupGate: null };
  const rows = await db
    .select({ meta: digests.meta, createdAt: digests.createdAt })
    .from(digests)
    .where(and(eq(digests.periodStart, date), eq(digests.periodEnd, date), isNull(digests.deletedAt)))
    .orderBy(desc(digests.createdAt));
  const matching = rows.filter((r) => {
    const m = r.meta as { auto?: boolean; slot?: string } | null | undefined;
    if (m?.auto !== true) return false;
    return !slot || (m.slot ?? "evening") === slot;
  });
  if (matching.length === 0) return { exists: false, cleanupGate: null };
  const gates = matching.map((r) => cleanupGateFromMeta(r.meta));
  return {
    exists: true,
    // Same-slot duplicate digests cover the same source window.  Prefer a
    // verified successful primary result; otherwise retain the newest block reason.
    cleanupGate: gates.find((g) => g.eligible) ?? gates[0],
  };
}

export async function hasAutoDigestFor(date: string, slot?: DigestSlot): Promise<boolean> {
  return (await autoDigestState(date, slot)).exists;
}

const DIGEST_SYSTEM = `너는 내 개인 투자 다이제스트 편집자다. 아래는 오늘 분석된 글들의 목록이다.
이를 바탕으로 한국어 마크다운 일일 리포트를 작성한다. 구성:

## 오늘의 핵심 3가지
- 가장 중요한 3가지를 불릿으로.

## 종목·테마별 업데이트
- 종목/테마별로 묶어 정리하고 각 항목에 영향(상승/하락/중립)을 표시.

## 주목할 신규 글
- 각 글을 \`- 한 줄 요약 [N] (영향)\` 형식으로 한 줄씩. 제목·URL은 쓰지 말고 글 번호 [N]만 단다.

규칙: 제공된 정보에 없는 내용을 지어내지 말 것. 글 인용은 번호 [N]로만 하고(제목·링크 직접 작성 금지), 시스템이 각주로 출처·원문 링크를 붙인다.`;

interface DigestItem {
  id: number;
  title: string | null;
  url: string | null;
  source: string;
  provider: string;
  impact: string | null;
  summary: string | null;
  body: string | null;
  tickers: string[] | null;
  themes: string[] | null;
}

/** Escape text for safe interpolation into raw HTML (digest renders via dangerouslySetInnerHTML). */
function escHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Permit only http(s) links in rendered HTML; anything else → no link. */
function safeUrl(u: string | null | undefined): string | null {
  const t = u?.trim();
  return t && /^https?:\/\//i.test(t) ? t : null;
}

/**
 * Where a [N] footnote should jump on CLICK: straight to the original (new tab).
 * Telegram has no external original → the Feed deep-link (?article=id, opens 보관함).
 * null = no link available, so the citation falls back to the 참조 원문 list (#ref-N).
 */
function citeHref(it: DigestItem): string | null {
  if (it.provider === "telegram") return `?article=${it.id}`;
  return safeUrl(it.url);
}

/**
 * Parse the inside of a citation bracket into in-range article numbers.
 * Supports "3", grouped "3, 5" / "3,5", and ranges "3-5" / "3–5".
 * Out-of-range and non-numeric segments are dropped; order/dedup preserved.
 */
function parseRefNums(inner: string, max: number): number[] {
  const out: number[] = [];
  const add = (n: number) => {
    if (n >= 1 && n <= max && !out.includes(n)) out.push(n);
  };
  for (const seg of inner.split(",")) {
    const s = seg.trim();
    if (!s) continue;
    const range = s.match(/^(\d+)\s*[-–]\s*(\d+)$/);
    if (range) {
      let a = Number(range[1]);
      let b = Number(range[2]);
      if (a > b) [a, b] = [b, a];
      for (let n = a; n <= b; n++) add(n);
    } else if (/^\d+$/.test(s)) {
      add(Number(s));
    }
  }
  return out;
}

/**
 * Turn numeric citations into footnote-style superscript links to the matching
 * "참조 원문" entry (#ref-N). Handles single [3], grouped [3, 5] / [3,5], and
 * ranges [3-5]; (?!\() avoids real markdown links; out-of-range/non-numeric
 * brackets are left untouched. The first occurrence of each number gets an id
 * so its footnote can link back.
 */
function linkifyRefs(md: string, rows: DigestItem[]): string {
  const seen = new Set<number>();
  return md.replace(/\[([\d, –-]+)\](?!\()/g, (m, inner) => {
    const nums = parseRefNums(inner, rows.length);
    if (nums.length === 0) return m;
    return nums
      .map((n) => {
        const it = rows[n - 1];
        const tip = escHtml(`${it.title ?? "(제목없음)"} — 출처: ${it.source}`);
        const idAttr = seen.has(n) ? "" : ` id="cite-${n}"`;
        seen.add(n);
        // Click the [N] to open the original directly in a new tab (hover still peeks
        // via data-tip). Only when there's no link at all do we fall back to the
        // 참조 원문 list (#ref-N), which the client intercepts to scroll down.
        const href = citeHref(it);
        const linkAttrs = href
          ? `href="${escHtml(href)}" target="_blank" rel="noopener noreferrer"`
          : `href="#ref-${n}"`;
        return `<sup class="cite"${idAttr} data-tip="${tip}"><a ${linkAttrs}>[${n}]</a></sup>`;
      })
      .join("");
  });
}

/** Deterministic numbered "참조 원문" list — footnote targets carrying each pick's link. */
function sourceLinks(rows: DigestItem[]): string {
  const items = rows.map((it, i) => {
    const n = i + 1;
    const title = escHtml(it.title ?? "(제목없음)");
    const src = escHtml(it.source);
    let main: string;
    if (it.provider === "telegram") {
      // Telegram has no viewable original (private channels) or a members-only
      // t.me link, so link to the Feed (new tab) deep-linked to this article,
      // where the collected message body is stored and readable.
      main =
        `<a href="?article=${it.id}" class="ref-feed" target="_blank" rel="noopener">${title}</a>` +
        ` <span class="ref-src">— 출처: ${src} · 피드에서 원문 보기 ↗</span>`;
    } else {
      const url = safeUrl(it.url);
      const titleHtml = url
        ? `<a href="${escHtml(url)}" target="_blank" rel="noopener noreferrer">${title}</a>`
        : title;
      main = `${titleHtml} <span class="ref-src">— 출처: ${src}</span>`;
    }
    const back = `<a href="#cite-${n}" class="ref-back" title="본문으로">↩</a>`;
    return `  <li id="ref-${n}">${main} ${back}</li>`;
  });
  // Collapsed by default (native <details>): [N] now jumps straight to the source,
  // so this list is a bibliography/목차, kept out of the way but still available.
  return (
    `\n<details class="digest-refs-wrap">\n` +
    `<summary>참조 원문 (${rows.length})</summary>\n` +
    `<ol class="digest-refs">\n${items.join("\n")}\n</ol>\n</details>\n`
  );
}

export interface GenerateDigestOpts {
  /** KST date YYYY-MM-DD (inclusive). Defaults to today. */
  start?: string;
  /** KST date YYYY-MM-DD (inclusive). Defaults to `start`. */
  end?: string;
  /** Display name. Defaults to the period string. */
  title?: string;
  /** Mark as a system-generated (cron) digest. */
  auto?: boolean;
  /** Auto-run slot: cover only that part of the day window (14시분/21시분). */
  slot?: DigestSlot;
  /** Synthesize from saved digests in range instead of the feed (past dates). */
  fromDigests?: boolean;
  /** After generating, sweep this window's (non-saved) feed picks to trash. */
  trashFeedAfter?: boolean;
}

const DIGEST_MAX_TOKENS = (): number => Number(process.env.DIGEST_MAX_TOKENS ?? 8192);

/** Thinking and final prose share max_tokens. Reserve room for both so the model does
 * not spend the whole old 8K/12K cap on reasoning and return an empty report. */
function finalMaxTokens(model: string, thinking?: AnalysisConfig["digestFinalThinking"]): number {
  return digestFinalTokenBudget(
    model,
    DIGEST_MAX_TOKENS(),
    Number(process.env.DIGEST_FINAL_THINKING_TOKENS ?? process.env.DIGEST_PRO_THINKING_TOKENS ?? DIGEST_FINAL_THINKING_TOKEN_FLOOR),
    thinking,
  );
}

// ── Map-reduce synthesis (large windows) ────────────────────────────
// Above DIGEST_MAP_ITEMS picks, the window is split into size-balanced chunks
// (each ≤ ITEMS and ≤ CHARS of content) that are partial-summarized in parallel,
// then one final call synthesizes the digest from those summaries. Keeps every
// call small: no context overflow, no "lost in the middle" skipping.
const MAP_MAX_ITEMS = (): number => Math.max(5, Number(process.env.DIGEST_MAP_ITEMS ?? 30));
const MAP_MAX_CHARS = (): number => Math.max(10_000, Number(process.env.DIGEST_MAP_CHARS ?? 45_000));
// 맵은 글마다 사실 1~3문장 + 출처 성격·조건/반론·연결 가설을 누락 없이 남겨야 하므로
// 12K 여유를 둔다(Claude는 하한 16K). 상한은 실제 사용량 과금이라 일찍 멈추면 그대로 절약된다.
const MAP_MAX_TOKENS = (): number => Number(process.env.DIGEST_MAP_TOKENS ?? 12000);
const MAP_RETRY_TOKENS = (): number =>
  Number(process.env.DIGEST_MAP_RETRY_TOKENS ?? MAP_MAX_TOKENS() * 2);
/**
 * Claude map ceiling, independent of DeepSeek-era DIGEST_MAP_TOKENS (often 8000,
 * which Claude's 16K floor turned into 16K for both the call and its "doubled"
 * retry). A 30~40-article batch with labels/conditions/hypotheses needs ~20K.
 * A cap, not a target: only generated tokens are billed.
 */
export const CLAUDE_MAP_MAX_TOKENS = 32_000;
/**
 * At most 3 halvings per top-level batch (40 → 20 → 10 → 5 along one path). The
 * budget is shared by the whole batch, so a runaway answer costs at most 7 calls
 * of ≤32K output instead of doubling at every level.
 */
const MAP_SPLIT_MAX_DEPTH = 3;
export function mapTokenBudget(model: string, thinking: AnalysisConfig["digestMapThinking"], retry = false): number {
  const configured = retry ? MAP_RETRY_TOKENS() : MAP_MAX_TOKENS();
  if (providerFor(model) === "anthropic") {
    // A malformed env ("8k", "8,000") is NaN: never let it drop Claude back to the 16K floor.
    const usable = Number.isFinite(configured) && configured > 0 ? configured : 0;
    return claudeMaxTokens(Math.max(usable, retry ? CLAUDE_MAP_MAX_TOKENS * 2 : CLAUDE_MAP_MAX_TOKENS));
  }
  return thinkingTokenBudget(configured, thinking);
}
const MAP_CONCURRENCY = 3;
/** Actual size of title + filter summary + the complete prepared reading. */
function itemSize(it: Pick<DigestItem, "title" | "body" | "summary">): number {
  const bodyLen = (it.body ?? "").length;
  return (it.title?.length ?? 0) + (it.summary?.length ?? 0) + bodyLen + 80; // + envelope
}

/** One item as presented to the LLM — [N] is the GLOBAL citation number. The 1차
 *  요약 (dense) rides alongside the body excerpt so a long article's gist survives
 *  even when its tail is clipped. The URL is omitted on purpose: the citation rule
 *  forbids writing links, so feeding URLs is pure wasted tokens. */
function renderItem(it: DigestItem, n: number): string {
  const summary = it.summary?.trim();
  const body = it.body ?? "";
  return (
    `[${n}] 제목: ${it.title ?? "(제목없음)"}\n` +
    `출처: ${it.source}\n` +
    (summary ? `요약: ${summary}\n` : "") +
    // A summary-only item must not print the summary twice (요약: + 본문: fallback).
    `본문:\n${body || (summary ? "(본문 없음 — 위 요약 참조)" : "(내용 없음)")}`
  );
}

/**
 * Split row indices into balanced chunks for the map stage. Greedy LPT: walk
 * items largest-first, placing each into the lightest chunk that still has room
 * (≤ MAX_ITEMS and ≤ MAX_CHARS) — so long reads and one-liners mix instead of
 * count-only slicing putting 30 long articles in one chunk and 30 tweets in
 * another. Chunk count starts at the minimum the caps allow, growing only if
 * packing fails. Indices inside a chunk stay in feed order for readability.
 */
export function packChunks(rows: Pick<DigestItem, "title" | "body" | "summary">[]): number[][] {
  const maxItems = MAP_MAX_ITEMS();
  const maxChars = MAP_MAX_CHARS();
  const sizes = rows.map(itemSize);
  const total = sizes.reduce((a, b) => a + b, 0);
  let k = Math.max(Math.ceil(rows.length / maxItems), Math.ceil(total / maxChars), 1);
  for (; ; k++) {
    const chunks: number[][] = Array.from({ length: k }, () => []);
    const loads = new Array<number>(k).fill(0);
    const order = rows.map((_, i) => i).sort((a, b) => sizes[b] - sizes[a]);
    let ok = true;
    for (const i of order) {
      let best = -1;
      for (let c = 0; c < k; c++) {
        if (chunks[c].length >= maxItems) continue;
        // An oversized lone item may exceed CHARS in its own chunk (can't split an article).
        if (chunks[c].length > 0 && loads[c] + sizes[i] > maxChars) continue;
        if (best === -1 || loads[c] < loads[best]) best = c;
      }
      if (best === -1) {
        ok = false;
        break;
      }
      chunks[best].push(i);
      loads[best] += sizes[i];
    }
    if (ok) {
      for (const c of chunks) c.sort((a, b) => a - b);
      return chunks.filter((c) => c.length > 0);
    }
  }
}

export const MAP_SYSTEM =
  "★ 모든 출력은 반드시 한국어로 작성한다. 중국어·일본어 절대 금지. (영어 고유명사·티커만 예외)\n\n" +
  "너는 다이제스트 1단계 정리자다. 아래는 오늘 선별된 글 전체 중 일부 묶음이다. " +
  "한 건도 빠짐없이, 글마다 다음 형식으로 압축한다:\n" +
  "`- [번호] [출처 성격] 핵심 사실 1~3문장 (종목/테마, 영향: 상승/하락/중립) · 조건/반론: … · [연결 가설] …`\n" +
  "- [출처 성격]: 입력 요약에 표시된 출처·검증 라벨(예: 공식·확정/신뢰 보도/업계 전언/미확인 찌라시/소셜 관찰/개인 해석, " +
  "[원문 확인 필요])을 그대로 옮긴다. 요약에 표시가 없으면 원문으로 판단하고, 판단할 수 없으면 [출처 미표시]로 쓴다. 미확인 정보를 확정처럼 바꾸지 않는다.\n" +
  "- 조건/반론: 원문·요약에 있는 핵심 전제·조건·한계·반론·반대 신호가 있으면 짧게 남기고, 없으면 이 부분은 생략한다.\n" +
  "- [연결 가설]: 입력 요약에 '연결 가설'이 있으면 가장 중요한 하나를 짧게 옮긴다. 새 가설을 만들지 말고 사실처럼 쓰지 않는다. 없으면 생략한다.\n" +
  "- 한 글에 서로 다른 사건이 여러 개면 합치지 말고 같은 [번호]로 줄을 나눠 모두 남긴다.\n" +
  "- 길이: 글마다 보통 1~2줄, 한 줄은 200자 안팎으로 짧게 쓴다. 사건이 여러 개인 글만 사건마다 한 줄씩 늘린다. " +
  "줄이더라도 수치·주체·출처 성격은 빼지 않고, 조건/반론·연결 가설은 짧은 구로 쓴다.\n" +
  "번호는 입력에 적힌 [N]을 그대로 쓴다(새로 매기지 마라). 제목·URL은 쓰지 않는다. " +
  "이 출력은 2단계 종합의 유일한 입력이 되므로, 여러 글의 의견을 종합하지 말고 투자 판단에 쓰일 구체 정보(수치·날짜·주체·조건·근거)와 " +
  "출처 성격·반론을 보존하는 데 집중한다.";

/**
 * Map stage: partial-summarize each chunk (bounded concurrency), keeping global [N]s.
 * A batch whose answer hits the output cap is split in half and re-summarized
 * (sequentially, up to MAP_SPLIT_MAX_DEPTH) instead of resending the same input;
 * a sub-batch that still fails becomes an explicit placeholder for its own numbers
 * only, so one oversized batch no longer drops 30~40 articles from the report.
 */
export async function mapStage(
  rows: DigestItem[],
  chunks: number[][],
  model: string,
  trace: ModelTrace,
  configuredThinking?: AnalysisConfig["digestMapThinking"],
  configuredEffort?: AnalysisConfig["digestMapEffort"],
  invoke: CompleteFn = complete,
): Promise<string[]> {
  const thinking = digestThinkingMode(model, "map", configuredThinking);
  const partials = new Array<string>(chunks.length);
  const failed: string[] = [];
  let succeededUnits = 0;
  let failureCause: unknown;
  const runUnit = async (indices: number[], depth: number, label: string, budget: { splits: number }): Promise<string> => {
    const body = indices.map((i) => renderItem(rows[i], i + 1)).join("\n\n---\n\n");
    const canSplit = indices.length > 1 && depth < MAP_SPLIT_MAX_DEPTH && budget.splits < MAP_SPLIT_MAX_DEPTH;
    try {
      const text = await completeDigestStage(
        {
          model,
          system: MAP_SYSTEM,
          user: `전체 ${rows.length}건 중 이 묶음 ${indices.length}건:\n\n${body}`,
          maxTokens: mapTokenBudget(model, thinking),
          thinking,
          effort: configuredEffort,
        },
        {
          stage: "map",
          retryMaxTokens: mapTokenBudget(model, thinking, true),
          splitOnOutputLimit: canSplit,
          retryOnOutputLimit: indices.length === 1,
        },
        trace,
        invoke,
      );
      succeededUnits++;
      return text;
    } catch (err) {
      const nums = indices.map((i) => i + 1);
      if (canSplit && isOutputLimitFailure(err)) {
        const mid = Math.ceil(indices.length / 2);
        console.warn(
          `[digest:${trace.runId}] 묶음 ${label} 출력 한도 초과([${nums[0]}]~[${nums[nums.length - 1]}]) — ` +
            `같은 입력 재전송 대신 ${mid}+${indices.length - mid}건으로 나눠 다시 정리`,
        );
        budget.splits++;
        // Sequential halves keep the input-token burst within the map concurrency.
        const left = await runUnit(indices.slice(0, mid), depth + 1, `${label}a`, budget);
        const right = await runUnit(indices.slice(mid), depth + 1, `${label}b`, budget);
        return `${left.trim()}\n${right.trim()}`;
      }
      // 묶음 하나가 죽어도 나머지는 살린다. 단 **구멍을 숨기지 않는다** — 2단계 종합에
      // 실패 사실을 명시해, LLM이 없는 내용을 지어내거나 "입력이 비었다"고만 답하지 않게 한다.
      failed.push(label);
      failureCause ??= err;
      console.error(`[digest] 묶음 ${label} 요약 실패([${nums[0]}]~[${nums[nums.length - 1]}]):`, err);
      return `(이 묶음 ${indices.length}건은 1단계 요약에 실패해 내용이 없습니다. 번호 [${nums.join("], [")}] — 이 번호들은 인용하지 마세요.)`;
    }
  };
  for (let i = 0; i < chunks.length; i += MAP_CONCURRENCY) {
    await Promise.all(
      chunks.slice(i, i + MAP_CONCURRENCY).map(async (_, j) => {
        partials[i + j] = await runUnit(chunks[i + j], 0, String(i + j + 1), { splits: 0 });
      }),
    );
  }
  if (succeededUnits === 0) {
    // 전부 실패면 종합할 재료가 없다 — 쓸모없는 리포트를 저장하느니 명확히 실패시킨다.
    throw new Error(`다이제스트 1단계 요약이 전부 실패했습니다(${chunks.length}개 묶음). 위 [digest]·[llm] 로그에서 원인을 확인하세요.`, { cause: failureCause });
  }
  if (failed.length > 0) console.warn(`[digest] 묶음 ${failed.join(", ")} 실패 — 나머지로 종합 진행`);
  return partials;
}

/** This window's relevant feed picks: period's important + saved items (both date-matched to the window). */
async function fetchFeedRows(start: Date, end: Date): Promise<DigestItem[]> {
  return db
    .select({
      id: articles.id,
      title: articles.title,
      url: articles.url,
      source: sources.label,
      provider: sources.provider,
      impact: analyses.impact,
      summary: analyses.summary,
      body: articles.body,
      tickers: analyses.tickers,
      themes: analyses.themes,
    })
    .from(analyses)
    .innerJoin(articles, eq(analyses.articleId, articles.id))
    .innerJoin(sources, eq(articles.sourceId, sources.id))
    .where(
      and(
        eq(analyses.relevant, true),
        eq(analyses.needsSourceReview, false),
        isNull(articles.deletedAt),
        // window-bounded by feed-entry time, then important OR saved
        gte(analyses.createdAt, start),
        lt(analyses.createdAt, end),
        or(
          eq(analyses.lowPriority, false), // 중요
          eq(analyses.saved, true), //        ⭐저장
        ),
      ),
    )
    .orderBy(desc(articles.publishedAt))
    .then((r) => r.map((x) => ({ ...x, source: x.source ?? "(출처 미상)" })));
}

/** Counts explain an empty feed lookup without changing its eligibility rules.
 * Exclusions are disjoint within the selected analysis-time window; pending
 * analysis has no analysis timestamp yet and is explicitly counted globally. */
async function emptyFeedDiagnostics(start: Date, end: Date) {
  const [[excluded], [pending]] = await Promise.all([
    db.select({
      review: sql<number>`count(case when ${articles.deletedAt} is null and ${analyses.needsSourceReview} = false and ${analyses.lowPriority} = true and ${analyses.saved} = false then 1 end)`,
      sourceReview: sql<number>`count(case when ${articles.deletedAt} is null and ${analyses.needsSourceReview} = true then 1 end)`,
      trashed: sql<number>`count(case when ${articles.deletedAt} is not null then 1 end)`,
    }).from(analyses)
      .innerJoin(articles, eq(analyses.articleId, articles.id))
      .innerJoin(sources, eq(articles.sourceId, sources.id))
      .where(and(eq(analyses.relevant, true), gte(analyses.createdAt, start), lt(analyses.createdAt, end))),
    db.select({ n: sql<number>`count(*)` }).from(articles)
      .leftJoin(analyses, eq(analyses.articleId, articles.id))
      .where(and(isNull(analyses.id), isNull(articles.deletedAt))),
  ]);
  const now = new Date();
  const deferred = shouldDeferAutomaticAnalysis(now);
  const minute = kstMinuteOfDay(now);
  const window = ANALYSIS_PEAK_WINDOWS_KST.find((w) => minute >= w.startMinute && minute < w.endMinute);
  return {
    excluded: { review: Number(excluded?.review ?? 0), sourceReview: Number(excluded?.sourceReview ?? 0), trashed: Number(excluded?.trashed ?? 0) },
    pendingAnalysis: Number(pending?.n ?? 0),
    automaticAnalysisDeferred: deferred,
    ...(deferred && window ? { analysisResumeHour: window.endMinute / 60 } : {}),
  };
}

interface SrcDigest {
  id: number;
  title: string | null;
  periodStart: string | null;
  periodEnd: string | null;
  markdown: string;
}

/** Saved (non-trashed) digests whose period overlaps [startDate, endDate]. */
async function fetchDigestsInRange(startDate: string, endDate: string): Promise<SrcDigest[]> {
  return db
    .select({
      id: digests.id,
      title: digests.title,
      periodStart: digests.periodStart,
      periodEnd: digests.periodEnd,
      markdown: digests.markdown,
    })
    .from(digests)
    .where(
      and(
        isNull(digests.deletedAt),
        lte(digests.periodStart, endDate),
        gte(digests.periodEnd, startDate),
      ),
    )
    .orderBy(digests.periodStart);
}

/** Strip footnote citations + the "참조 원문" block so a digest's prose can feed another LLM pass. */
function stripDigestHtml(md: string): string {
  return md
    .replace(/<sup class="cite"[^>]*>[\s\S]*?<\/sup>/g, "")
    // New collapsible wrapper, plus the legacy <h2>참조 원문</h2>…</ol> form for
    // digests saved before this change.
    .replace(/\n*<details class="digest-refs-wrap">[\s\S]*?<\/details>\s*/g, "")
    .replace(/\n*<h2>참조 원문<\/h2>[\s\S]*?<\/ol>\s*/g, "")
    .trim();
}

/** LLM synthesis of this window's feed picks → markdown with footnote refs.
 *  Small windows go in one call; large ones run map-reduce (see packChunks). */
async function synthesizeFromFeed(
  rows: DigestItem[],
  startDate: string,
  endDate: string,
  title: string,
  cfg: AnalysisConfig,
  mapModel: string,
  finalModel: string,
  trace: ModelTrace,
): Promise<string> {
  if (!hasLLM()) return buildFallbackMarkdown(title, rows);
  const citeRules =
    "\n\n[인용·링크 규칙(필수)] 글을 언급·요약·추천(특히 '원문 정독 추천')할 때 제목 텍스트나 URL을 본문에 직접 쓰지 마라. " +
    "반드시 위 입력의 글 번호만 대괄호 숫자로 단다(예: [3]). 한 글을 여러 번 언급해도 같은 번호를 쓴다. " +
    "'나머지 한 줄 정리'·'기타' 같은 목록을 포함해 글을 가리키는 모든 항목에 번호를 빠짐없이 단다(누락 금지). " +
    "한 줄에서 여러 글을 묶을 때는 글마다 번호를 단다: [3][5] 또는 [3, 5] 형식(범위 [3-5]도 가능). " +
    "시스템이 이 번호를 윗첨자 각주로 바꿔 클릭 시 원문(새 탭)으로 바로 연결하고, 하단 '참조 원문' 목록에도 링크를 남긴다. " +
    "'[제목](링크)' 형태가 떠올라도 절대 쓰지 말고 번호만 남겨라.";
  const system =
    "★ 모든 출력은 반드시 한국어로 작성한다. 중국어·일본어 절대 금지. (영어 고유명사·티커만 예외)\n\n" +
    (cfg.digestInstructions?.trim() || DIGEST_SYSTEM) +
    "\n[읽기 범위] 입력은 수집된 본문 전체 또는 모든 구간을 끝까지 읽은 요약이다. 요약·분할 형식만 보고 '본문이 잘렸다'고 판단하지 마라. 수집 범위 표시가 일부 수집일 때만 그 제한을 명시하라. 2차 전언 여부와 정보 신뢰도는 수집 제한 자체가 아니라 글의 출처·근거로 판단하라.\n" +
    citeRules;

  let report: string;
  if (rows.length <= MAP_MAX_ITEMS() && rows.reduce((sum, row) => sum + itemSize(row), 0) <= MAP_MAX_CHARS()) {
    const user =
      `기간: ${startDate} ~ ${endDate}\n\n1차로 선별된 글 (${rows.length}건). 본문을 읽고 종합하라:\n\n` +
      rows.map((it, i) => renderItem(it, i + 1)).join("\n\n---\n\n");
    await reportDigestProgress("최종 보고서를 작성하고 있습니다. API 응답을 기다리는 중입니다.");
    report = await completeDigestStage(
      {
        model: finalModel,
        system,
        user,
        maxTokens: finalMaxTokens(finalModel, cfg.digestFinalThinking),
        thinking: digestThinkingMode(finalModel, "final", cfg.digestFinalThinking),
        effort: cfg.digestFinalEffort,
      },
      {
        stage: "final",
        fallbackModel: mapModel,
        fallbackThinking: digestThinkingMode(mapModel, "map", cfg.digestMapThinking),
        fallbackMaxTokens: finalMaxTokens(mapModel, digestThinkingMode(mapModel, "map", cfg.digestMapThinking)),
        retryPrimary: false,
      fallbackEffort: mapStageEffort(cfg),
      },
      trace,
    );
  } else {
    const chunks = packChunks(rows);
    console.log(`[digest] map-reduce: ${rows.length}건 → ${chunks.length}청크 (≤${MAP_MAX_ITEMS()}건/청크)`);
    await reportDigestProgress(`자료 정리 중입니다 (${rows.length}개 글, ${chunks.length}개 묶음).`);
    const partials = await mapStage(rows, chunks, mapModel, trace, cfg.digestMapThinking, mapStageEffort(cfg));
    const user =
      `기간: ${startDate} ~ ${endDate}\n\n` +
      `1차로 선별된 글 ${rows.length}건을 1단계에서 글별로 압축 정리했다(글마다 전역 번호 [N]). ` +
      `아래 정리 목록을 원문 대신 읽고 종합하라. 인용 번호는 입력의 [N]을 그대로 사용한다:\n\n` +
      partials.map((p, i) => `### 묶음 ${i + 1}\n${p.trim()}`).join("\n\n");
    await reportDigestProgress("최종 보고서를 작성하고 있습니다. API 응답을 기다리는 중입니다.");
    report = await completeDigestStage(
      {
        model: finalModel,
        system,
        user,
        maxTokens: finalMaxTokens(finalModel, cfg.digestFinalThinking),
        thinking: digestThinkingMode(finalModel, "final", cfg.digestFinalThinking),
        effort: cfg.digestFinalEffort,
      },
      {
        stage: "final",
        fallbackModel: mapModel,
        fallbackThinking: digestThinkingMode(mapModel, "map", cfg.digestMapThinking),
        fallbackMaxTokens: finalMaxTokens(mapModel, digestThinkingMode(mapModel, "map", cfg.digestMapThinking)),
        retryPrimary: false,
      fallbackEffort: mapStageEffort(cfg),
      },
      trace,
    );
  }
  return `${linkifyRefs(report.trim(), rows)}\n${sourceLinks(rows)}`;
}

/** LLM synthesis of saved digests (past dates, when the feed is gone). No per-article refs. */
async function synthesizeFromDigests(
  src: SrcDigest[],
  startDate: string,
  endDate: string,
  cfg: AnalysisConfig,
  mapModel: string,
  finalModel: string,
  trace: ModelTrace,
): Promise<string> {
  const inputs: string[] = [];
  for (const [i, d] of src.entries()) {
    await reportDigestProgress(`저장된 보고서 전체 읽기 ${i + 1}/${src.length} (보고서 #${d.id})`);
    const original = stripDigestHtml(d.markdown);
    const reading = hasLLM() ? await readWholeArticle({ body: original, model: readingStageModel(cfg, mapModel), runId: trace.runId,
      thinking: readingStageThinking(cfg), effort: readingStageEffort(cfg), instructions: cfg.summaryInstructions }) : null;
    inputs.push(`### 다이제스트 ${i + 1}: ${d.title ?? d.periodStart} (${d.periodStart} ~ ${d.periodEnd})\n${reading?.text ?? original}`);
  }
  const body = inputs.join("\n\n---\n\n");
  if (!hasLLM()) {
    return `# ${startDate} ~ ${endDate} 종합 (저장 다이제스트 ${src.length}건)\n\n${body}`;
  }
  const system =
    "★ 모든 출력은 반드시 한국어로 작성한다. 중국어·일본어 절대 금지. (영어 고유명사·티커만 예외)\n\n" +
    (cfg.digestInstructions?.trim() || DIGEST_SYSTEM) +
    "\n\n[소스 안내] 아래 입력은 이 기간에 이미 생성된 '다이제스트'들이다(원본 글이 아님). " +
    "이들을 종합해 기간 전체를 관통하는 상위 요약을 만든다. 중복은 합치고 흐름·변화·반복 주제를 정리하라. " +
    "원본 글 링크나 [N] 번호 인용은 쓰지 마라(소스가 다이제스트라 번호 매핑이 없다).";
  const user = `종합 기간: ${startDate} ~ ${endDate}\n\n이미 생성된 다이제스트 ${src.length}건:\n\n${body}`;
  await reportDigestProgress("저장된 보고서를 종합하고 있습니다. 최종 API 응답을 기다리는 중입니다.");
  const report = await completeDigestStage(
    {
      model: finalModel,
      system,
      user,
      maxTokens: finalMaxTokens(finalModel, cfg.digestFinalThinking),
      thinking: digestThinkingMode(finalModel, "final", cfg.digestFinalThinking),
      effort: cfg.digestFinalEffort,
    },
    {
      stage: "final",
      fallbackModel: mapModel,
      fallbackThinking: digestThinkingMode(mapModel, "map", cfg.digestMapThinking),
      fallbackMaxTokens: finalMaxTokens(mapModel, digestThinkingMode(mapModel, "map", cfg.digestMapThinking)),
      retryPrimary: false,
      fallbackEffort: mapStageEffort(cfg),
    },
    trace,
  );
  return report.trim();
}

/**
 * After the evening auto-digest, soft-delete this window's non-saved feed picks.
 * Only **important** telegram is kept alive (→ 보관함): its "original" has no URL
 * and is read via the digest's ?article deep link → feed.get (needs a non-deleted
 * row), so sweeping it would break past digests' "피드에서 원문 보기". But
 * **low-priority** telegram (검토 only — a digest never cites it, since digests
 * pull important OR saved) is swept like any other 검토 글. Source shells that
 * need a direct click are kept until the user resolves the 원문 확인 bucket.
 */
async function trashWindowFeed(start: Date, end: Date): Promise<number> {
  const rows = await db
    .select({ id: articles.id })
    .from(analyses)
    .innerJoin(articles, eq(analyses.articleId, articles.id))
    .innerJoin(sources, eq(articles.sourceId, sources.id))
    .where(
      and(
        eq(analyses.relevant, true),
        eq(analyses.saved, false),
        eq(analyses.needsSourceReview, false),
        // keep alive only important telegram; trash everything else in window
        or(ne(sources.provider, "telegram"), eq(analyses.lowPriority, true))!,
        isNull(articles.deletedAt),
        gte(analyses.createdAt, start),
        lt(analyses.createdAt, end),
      ),
    );
  if (rows.length === 0) return 0;
  await db
    .update(articles)
    .set({ deletedAt: new Date() })
    .where(inArray(articles.id, rows.map((r) => r.id)));
  return rows.length;
}

/**
 * Sweep a KST date range's window to trash WITHOUT generating a digest or logging
 * feedback — same soft-delete the 21시 cron does (saved & important-telegram kept).
 * Lets the user tidy past days (whose digests already exist) without polluting the
 * learning signal that a manual trash would create.
 */
export async function sweepWindow(startDate: string, endDate: string): Promise<number> {
  if (!hasDb) return 0;
  const { start, end } = kstRangeBounds(startDate, endDate);
  return trashWindowFeed(start, end);
}

/**
 * Generate a saved digest over a KST 21:00→21:00 window range. Normally
 * synthesizes that window's feed picks; for past dates (or `fromDigests`) it
 * synthesizes the saved digests overlapping the range instead. Inserts a
 * `digests` row (meta marks auto/source). Returns null if nothing to do.
 */
export async function generateDigest(
  opts: GenerateDigestOpts = {},
): Promise<{
  id: number;
  title: string;
  itemCount: number;
  trashed: number;
  cleanupGate: DigestCleanupGate;
} | null> {
  if (!hasDb) {
    console.warn("[digest] no DATABASE_URL — skipping.");
    return null;
  }
  // Manual digests with no explicit date are filed under the CALENDAR day (KST) of
  // the creation moment — midnight rollover, matching the date you'd naturally look
  // under: made 밤 10시 7/7 → "7/7" (that day's window, already closed at 07시), made
  // 새벽 1시 7/8 → "7/8". An explicit `start` (past-date backfill) wins.
  //
  // ⚠️ 예전엔 여기서 "사용자가 고른 날짜가 아직 안 닫힌 창(currentWindowDate)이면 실수겠거니"
  // 하고 조용히 kstToday()로 되돌렸다. 그 전제("아직 안 닫힌 창을 일부러 만들 사람은 없다")가
  // 틀렸다 — 07시 경계 루틴은 종합을 마친 창을 곧바로 휴지통으로 sweep하므로, 기본 날짜가
  // 가리키는 창은 **이미 비워진 창**이다. 오늘 모인 글로 다이제스트를 만들려면 열린 창을
  // 골라야 하는데 서버가 그걸 되돌려버려 **아예 불가능**했다(2026-08 사용자 보고).
  // 이제 사용자가 명시한 날짜는 그대로 존중한다. 날짜를 안 보내면(=기본) 만든 날로 파일링.
  const startDate = opts.start ?? kstToday();
  // Slot runs are single-day by definition (they split one day's window).
  const endDate = opts.slot ? startDate : opts.end ?? startDate;
  const title = opts.title?.trim() || (startDate === endDate ? `${startDate}` : `${startDate} ~ ${endDate}`);
  const { start, end } = opts.slot ? slotBounds(startDate, opts.slot) : kstRangeBounds(startDate, endDate);
  const cfg = await settingsRepo.getAnalysisConfig();
  const filterModel = cfg.filterModel || FILTER_MODEL();
  // By default the cheap/filter model also performs factual map compression.
  // A separate override lets users experiment without changing article filtering.
  const mapModel = cfg.digestMapModel || filterModel;
  const finalModel = cfg.analysisModel || ANALYSIS_MODEL();
  // Record the planned stages separately from emergency fallback attempts,
  // even when the same model is used with different thinking settings.
  const trace = newModelTrace(mapModel, finalModel);

  await reportDigestProgress("선택한 기간의 중요·저장 피드와 저장된 보고서를 확인하고 있습니다.");
  const input = await resolveDigestSources({ ...opts, llmConfigured: hasLLM() }, {
    feed: () => fetchFeedRows(start, end),
    digests: () => fetchDigestsInRange(startDate, endDate),
    emptyFeedDiagnostics: () => emptyFeedDiagnostics(start, end),
  });
  await reportDigestSources(input.counts);
  if (input.counts.source === "none") {
    await reportDigestProgress(opts.fromDigests
      ? "선택한 기간에 저장된 다이제스트가 없어 API를 호출하지 않았습니다."
      : "선택한 기간에 종합할 중요·저장 피드와 저장된 다이제스트가 없어 API를 호출하지 않았습니다.");
    console.log(`[digest] ${title}: no eligible inputs, skipping.`);
    return null;
  }
  const rows = input.feed;
  // Existing feed rows are upgraded on demand. Never feed only the head of a
  // long body to synthesis or silently skip a failed whole-article reading.
  if (hasLLM()) {
    for (const [index, row] of rows.entries()) {
      const label = opts.slot === "midday" ? "낮분" : opts.slot === "evening" ? "아침분" : "수동 생성";
      await reportDigestProgress(`${startDate} ${label}: 원문 수집·전체 읽기 준비 ${index + 1}/${rows.length} (글 #${row.id})`);
      const prepared = await withLlmUsageContext({ runId: trace.runId }, () => prepareStoredArticle(row.id, cfg));
      row.body = prepared.text;
    }
  }
  // Past dates: the window's feed was swept to trash, so fall back to saved
  // digests. (The auto cron never falls back — it just skips an empty day.)
  const useDigests = input.counts.source === "digests";

  let markdown: string;
  let meta: Record<string, unknown>;
  if (useDigests) {
    const src = input.digests;
    markdown = await synthesizeFromDigests(src, startDate, endDate, cfg, mapModel, finalModel, trace);
    meta = {
      itemCount: src.length,
      model: trace.primary,
      source: "digests",
      sourceDigestIds: src.map((d) => d.id),
      auto: !!opts.auto,
      models: trace,
      ...(opts.slot ? { slot: opts.slot } : {}),
    };
  } else {
    markdown = await synthesizeFromFeed(rows, startDate, endDate, title, cfg, mapModel, finalModel, trace);
    meta = {
      itemCount: rows.length,
      model: trace.primary,
      source: "feed",
      auto: !!opts.auto,
      models: trace,
      ...(opts.slot ? { slot: opts.slot } : {}),
    };
  }

  const map = trace.stages.map;
  const final = trace.stages.final;
  const cleanupGate = digestCleanupGate(trace);
  meta = { ...meta, cleanupGate };
  console.log(
    `[digest:${trace.runId}] ${title}: 자료 정리 ${map.used.join(" + ") || (map.attempts ? map.planned : "원문 직접")}` +
      ` → 최종 종합 ${final.used.join(" + ") || final.planned}` +
      (final.retries > 0 ? ` (최종 재시도 ${final.retries}회)` : "") +
      (trace.fallbacks > 0 ? ` · 폴백 ${trace.fallbacks}콜` : "") +
      (trace.failures > 0 ? ` · 실패 묶음 ${trace.failures}개` : ""),
  );

  const [res] = await db
    .insert(digests)
    .values({ title, periodStart: startDate, periodEnd: endDate, markdown, meta })
    .$returningId();

  await reportDigestProgress(`${title} 보고서를 저장했습니다.`, Number(res.id));

  let trashed = 0;
  if (opts.trashFeedAfter && !useDigests) {
    if (cleanupGate.eligible) {
      trashed = await trashWindowFeed(start, end);
    } else {
      console.warn(
        `[digest:${trace.runId}] feed sweep skipped: cleanup gate=${cleanupGate.reason}; source feed preserved.`,
      );
    }
  }
  console.log(
    `[digest:${trace.runId}] "${title}": saved (source=${String(meta.source)}, items=${Number(meta.itemCount)}` +
      `${trashed ? `, trashed=${trashed}` : ""}).`,
  );
  return { id: Number(res.id), title, itemCount: Number(meta.itemCount), trashed, cleanupGate };
}

type DigestRunResult = {
  id: number;
  title: string;
  itemCount: number;
  trashed: number;
  cleanupGate: DigestCleanupGate;
} | null;

/** M시 cron: generate the 낮분 digest (오늘 H시~M시, label = 생성일) if it doesn't
 *  exist yet. NEVER sweeps and never touches the filter memo — that's the boundary run. */
export async function runMiddayDigest(date = middayLabelDate()): Promise<DigestRunResult> {
  if (await hasMiddayFor(date)) return null;
  return generateDigest({ auto: true, slot: "midday", start: date });
}

/**
 * 21시 routine (digest part): backfill a missed 14시분, generate the 21시분
 * (오늘14시~21시), then sweep the WHOLE day window (어제21시~오늘21시) — but only
 * when the morning digest's configured final model completed without map holes.
 * Emergency fallback reports are saved while their source feed is preserved.
 * Slot guards make this safe to re-run (boot catch-up, manual button).
 */
export async function runDailyDigests(date = kstToday()): Promise<{
  midday: DigestRunResult;
  evening: DigestRunResult;
  middayExisted: boolean;
  eveningExisted: boolean;
  swept: number;
  sweepSkippedReason: string | null;
}> {
  // 낮분 backfill targets ITS generation day — the day the window's M시 fell on.
  const middayDate = middayLabelFor(date);
  await reportDigestProgress(`${middayDate} 낮분 보충 여부를 확인하고 있습니다.`);
  const middayExisted = await hasMiddayFor(middayDate);
  const midday = middayExisted ? null : await generateDigest({ auto: true, slot: "midday", start: middayDate });
  await reportDigestProgress(`${date} 아침분을 확인하고 있습니다.`);
  const existingEvening = await autoDigestState(date, "evening");
  const eveningExisted = existingEvening.exists;
  const evening = eveningExisted ? null : await generateDigest({ auto: true, slot: "evening", start: date });
  let swept = 0;
  let sweepSkippedReason: string | null = null;
  if (middayExisted || eveningExisted || midday || evening) {
    const gate = evening?.cleanupGate ?? existingEvening.cleanupGate;
    if (gate?.eligible) {
      await reportDigestProgress("보고서 생성을 마쳐 피드 정리를 진행하고 있습니다.");
      swept = await sweepWindow(date, date);
    } else {
      sweepSkippedReason = gate?.reason ?? "morning_digest_missing";
      console.warn(
        `[digest] ${date}: 07시 피드 정리 보류 (${sweepSkippedReason}) — 원문 피드를 남깁니다.`,
      );
    }
  }
  return { midday, evening, middayExisted, eveningExisted, swept, sweepSkippedReason };
}

function buildFallbackMarkdown(title: string, rows: DigestItem[]): string {
  const lines = [`# ${title}`, "", "## 주목할 신규 글", ""];
  for (const it of rows) {
    const link = it.url ? `[${it.title ?? "(제목없음)"}](${it.url})` : it.title ?? "(제목없음)";
    lines.push(`- ${link} — 출처: ${it.source} (${it.impact ?? "neutral"})`);
    if (it.summary) lines.push(`  - ${it.summary}`);
  }
  return lines.join("\n");
}
