/**
 * 자동 분석 멈춤 감시.
 *
 * ⚠️ 2026-12-19 운영 사고: 분석 배치 하나가 끝나지 않은 채 12/8부터 11일 동안 남아,
 * 15분마다 "이전 분석이 아직 실행 중"으로 모든 분석이 건너뛰어졌다(API 사용 0, 피드 0건).
 * 수집은 계속돼 미분석 글만 쌓였다. 서버 재시작 말고는 풀 방법이 없었다.
 *
 * 대책은 두 겹이다.
 * 1. Claude 호출마다 시간 상한(`claudeCallDeadlineMs`, anthropic.ts) — 응답이 끝나지 않는
 *    호출을 끊어 일반 실패(재시도·3회 보류)로 처리한다.
 * 2. 그래도 원인을 모르는 대기(잠금·DB 등)로 배치가 진전 없이 멈추면, 무엇이 걸려 있는지
 *    로그를 남기고 프로세스를 종료한다. Railway가 다시 띄우며(재시작 정책 On Failure),
 *    재시작 시 그 글의 예약 시도는 1회로 세져 같은 글이 반복해서 막으면 3회 뒤 보류된다.
 *
 * 진전 = 배치 안의 글 하나가 끝났거나, LLM 호출 하나가 끝났을 때.
 */

interface ArticleState { stage: string; since: number }
interface LlmCallState { model: string; stage: string; articleId: number | null; since: number }

let batchStartedAt: number | null = null;
let lastProgressAt = 0;
const articlesInFlight = new Map<number, ArticleState>();
const callsInFlight = new Map<number, LlmCallState>();
let nextCallId = 1;

/** 0 이하면 감시를 끈다. 정상 배치는 몇 분마다 글·호출이 끝나므로 60분 무진전은 멈춤이다. */
export function analysisStallLimitMs(): number {
  const raw = process.env.ANALYSIS_STALL_MINUTES;
  const minutes = raw === undefined || raw.trim() === "" ? 60 : Number(raw);
  if (!Number.isFinite(minutes) || minutes <= 0) return 0;
  // A Claude call may legitimately run up to its own deadline; never undercut a long one.
  return Math.max(15, minutes) * 60_000;
}

export function analysisBatchStarted(now = Date.now()): void {
  batchStartedAt = now;
  lastProgressAt = now;
}
export function analysisBatchFinished(): void {
  batchStartedAt = null;
  articlesInFlight.clear();
}
export function markAnalysisProgress(now = Date.now()): void {
  lastProgressAt = now;
}

export function articleStage(articleId: number, stage: string, now = Date.now()): void {
  articlesInFlight.set(articleId, { stage, since: now });
}
export function articleDone(articleId: number, now = Date.now()): void {
  articlesInFlight.delete(articleId);
  markAnalysisProgress(now);
}

/** Returns a token for `llmCallEnded`. Metadata only: no prompt or text is kept. */
export function llmCallStarted(info: Omit<LlmCallState, "since">, now = Date.now()): number {
  const id = nextCallId++;
  callsInFlight.set(id, { ...info, since: now });
  return id;
}
export function llmCallEnded(id: number, now = Date.now()): void {
  callsInFlight.delete(id);
  markAnalysisProgress(now);
}

export interface AnalysisStall { runningMs: number; idleMs: number; detail: string }

/** A running batch with no progress for longer than the limit, or null. */
export function analysisStall(now = Date.now()): AnalysisStall | null {
  const limit = analysisStallLimitMs();
  if (!limit || batchStartedAt === null) return null;
  const idleMs = now - lastProgressAt;
  if (idleMs < limit) return null;
  return { runningMs: now - batchStartedAt, idleMs, detail: describeAnalysisInFlight(now) };
}

/** Elapsed time of the current batch, for the "still running" log line. */
export function analysisBatchElapsed(now = Date.now()): { runningMs: number; idleMs: number } | null {
  return batchStartedAt === null ? null : { runningMs: now - batchStartedAt, idleMs: now - lastProgressAt };
}

const minutes = (ms: number) => `${Math.max(0, Math.round(ms / 60_000))}분`;

export function describeAnalysisInFlight(now = Date.now()): string {
  const articlesText = [...articlesInFlight].map(([id, s]) => `글 #${id} ${s.stage}(${minutes(now - s.since)}째)`);
  const callsText = [...callsInFlight.values()].map(c =>
    `${c.model} ${c.stage}${c.articleId === null ? "" : ` 글 #${c.articleId}`} 호출(${minutes(now - c.since)}째)`);
  const parts = [...articlesText, ...callsText];
  return parts.length ? parts.join(", ") : "진행 중으로 기록된 글·호출 없음(대기 지점 불명)";
}

/** Test hook. */
export function resetAnalysisWatchForTests(): void {
  batchStartedAt = null;
  lastProgressAt = 0;
  articlesInFlight.clear();
  callsInFlight.clear();
}
