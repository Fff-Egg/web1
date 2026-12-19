import cron from "node-cron";
import { collectAll } from "./workers/collect.js";
import { analysisBatchSize, runAnalysis } from "./analysis/analyze.js";
import {
  isAutomaticAnalysisPeakAvoidanceEnabled,
  refreshAnalysisFilterProviderHint,
  shouldDeferAutomaticAnalysis,
} from "./analysis/schedule.js";
import {
  kstToday,
  kstHour,
  hasAutoDigestFor,
  hasMiddayFor,
  runMiddayDigest,
  middayHour,
  middayLabelDate,
  slotBounds,
} from "./digest/digest.js";
import { startBoundaryRun } from "./digest/boundaryRun.js";
import { eq } from "drizzle-orm";
import { db, hasDb } from "./db/client.js";
import { settings } from "./db/schema.js";
import { hasLLM } from "./analysis/anthropic.js";
import { analysisBatchElapsed, analysisStall, analysisStallLimitMs } from "./analysis/analysisWatch.js";
import { getStoredSnapshot, refreshMarketSnapshot } from "./market/index.js";

let analysisTask: Promise<void> | null = null;
let analysisTaskStartedAt = 0;
let exiting = false;

const mins = (ms: number) => Math.max(0, Math.round(ms / 60_000));

/**
 * Last resort for a hang whose cause is unknown (see analysis/analysisWatch.ts:
 * 2026-12-08~19 운영에서 배치 하나가 11일 동안 끝나지 않아 분석이 전부 멈췄다).
 * Log what is stuck, then exit so Railway's restart policy (On Failure, the
 * default) starts a fresh process — the same thing a manual Restart did.
 */
function stalledAnalysisMessage(now = Date.now()): string | null {
  if (!analysisTask) return null;
  const stall = analysisStall(now);
  if (stall) {
    return `자동 분석이 ${mins(stall.idleMs)}분째 진전 없이 멈춰 있습니다(배치 시작 ${mins(stall.runningMs)}분 전). 진행 중: ${stall.detail}`;
  }
  const limit = analysisStallLimitMs();
  // Stuck before the batch even started (settings read etc.): no batch is tracked yet.
  if (limit && !analysisBatchElapsed(now) && now - analysisTaskStartedAt >= limit) {
    return `자동 분석 작업이 ${mins(now - analysisTaskStartedAt)}분째 배치를 시작하지 못하고 있습니다(설정 읽기 등 준비 단계)`;
  }
  return null;
}

function exitIfAnalysisStalled(): boolean {
  if (exiting) return true;
  const message = stalledAnalysisMessage();
  if (!message) return false;
  exiting = true;
  console.error(`[scheduler] ${message}. 서버를 종료해 재시작으로 복구합니다 — Railway가 자동으로 다시 띄웁니다.`);
  setTimeout(() => process.exit(1), 1_000);
  return true;
}

async function runScheduledAnalysis(opts: { drain?: boolean; reason: string }): Promise<void> {
  if (analysisTask) {
    if (exitIfAnalysisStalled()) return;
    if (!opts.drain) {
      const elapsed = analysisBatchElapsed();
      const since = elapsed ? ` (배치 ${mins(elapsed.runningMs)}분째, 마지막 진행 ${mins(elapsed.idleMs)}분 전)` : "";
      console.log(`[scheduler] analyze ${opts.reason}: 이전 분석이 아직 실행 중이라 이번 호출은 건너뜁니다${since}.`);
      return;
    }
    console.log(`[scheduler] analyze ${opts.reason}: 실행 중인 배치를 기다린 뒤 적체 처리를 시작합니다.`);
    await analysisTask;
  }
  analysisTaskStartedAt = Date.now();
  const task = (async () => {
    await refreshAnalysisFilterProviderHint();
    const maxRounds = opts.drain
      ? Math.max(1, Number(process.env.ANALYSIS_DRAIN_MAX_ROUNDS ?? 20))
      : 1;
    let analyzed = 0;
    let relevant = 0;
    let errors = 0;
    let roundsRun = 0;
    for (let round = 0; round < maxRounds; round++) {
      // A very large backlog must not let a 13시 drain run into the 15시 peak.
      if (shouldDeferAutomaticAnalysis()) break;
      const r = await runAnalysis({ oldestFirst: !!opts.drain });
      roundsRun++;
      analyzed += r.analyzed;
      relevant += r.relevant;
      errors += r.errors;
      if (r.errors > 0 || r.analyzed < analysisBatchSize()) break;
    }
    console.log(
      `[scheduler] analyze ${opts.reason}: analyzed=${analyzed} relevant=${relevant} errors=${errors}` +
        (opts.drain ? ` rounds=${roundsRun}` : ""),
    );
  })();
  analysisTask = task;
  try {
    await task;
  } catch (err) {
    console.error(`[scheduler] analyze ${opts.reason} failed:`, err);
  } finally {
    if (analysisTask === task) analysisTask = null;
  }
}

/** 14시 routine: midday digest (어제21시~오늘14시) ONLY — no sweep, no memo. */
async function runMiddayRoutine(): Promise<void> {
  try {
    const r = await runMiddayDigest();
    if (r) console.log(`[scheduler] midday digest: "${r.title}" (${r.itemCount} items)`);
  } catch (err) {
    console.error("[scheduler] midday digest failed:", err);
  }
}

/** 21시 routine: fold the day's feedback into the filter memo, then generate
 *  the digests (backfilling a missed 14시분) and sweep only after a verified
 *  primary-final success. */
async function runEveningRoutine(): Promise<void> {
  try {
    const task = await startBoundaryRun();
    const result = await task.completion;
    console.log(`[scheduler] boundary ${result.id}: ${result.state} — ${result.message}`);
  } catch (err) {
    console.error("[scheduler] boundary task could not start:", err);
  }
}

/** node-cron can't replay a missed time; if a boundary or midday run was skipped
 *  (e.g. a deploy restarted the server across that hour), run it once on boot.
 *  The two checks are independent (midday and boundary can fall on different
 *  calendar days when the boundary is early, e.g. 07시). Slot guards in digest.ts
 *  make these double-run safe. */

/**
 * 부팅 시 catch-up 재시도 가드 (settings KV, 마이그레이션 불필요).
 *
 * ⚠️ 왜 필요한가 — 2026-08 실제로 돈이 샌 경로:
 * catch-up은 "오늘 자동 다이제스트가 저장돼 있나"로 실행 여부를 정한다. 그런데
 * **생성이 실패하면 아무것도 저장되지 않으므로** 다음 부팅 때 또 "없다"고 판단한다.
 * push = 자동 재배포 = 부팅이라, 문제를 고치려고 배포할 때마다 실패한 다이제스트를
 * 통째로 다시 만들었다(하루 11회, 입력의 83%가 동일 프롬프트 재전송, 출력 91.7만 토큰).
 * 진짜로 놓친 크론은 살려야 하니 끄지는 않고, **날짜별 시도 횟수에 상한**을 둔다.
 */
const CATCHUP_KEY = "digestCatchUp";
const CATCHUP_MAX = 2; // 하루 슬롯당 최대 시도 횟수

interface CatchUpState {
  date: string;
  evening: number;
  midday: number;
}

async function catchUpState(): Promise<CatchUpState> {
  const today = kstToday();
  if (!hasDb) return { date: today, evening: 0, midday: 0 };
  const rows = await db.select().from(settings).where(eq(settings.key, CATCHUP_KEY)).limit(1);
  const v = rows[0]?.value as unknown as CatchUpState | undefined;
  return v && v.date === today ? v : { date: today, evening: 0, midday: 0 };
}

async function bumpCatchUp(slot: "evening" | "midday"): Promise<void> {
  if (!hasDb) return;
  const st = await catchUpState();
  const value = { ...st, [slot]: st[slot] + 1 } as unknown as Record<string, unknown>;
  await db.insert(settings).values({ key: CATCHUP_KEY, value }).onDuplicateKeyUpdate({ set: { value } });
}

async function catchUpRoutines(digestHour: number): Promise<void> {
  try {
    const st = await catchUpState();
    // Boundary (HH:00) run for the window that closed this morning.
    if (kstHour() >= digestHour && !(await hasAutoDigestFor(kstToday(), "evening"))) {
      if (st.evening >= CATCHUP_MAX) {
        console.warn(
          `[scheduler] catch-up: ${digestHour}:00 boundary run은 오늘 이미 ${st.evening}회 시도해 건너뜁니다 ` +
            `— 계속 실패 중이라는 뜻이니 로그를 확인하고 수동 버튼으로 실행하세요.`,
        );
      } else {
        console.log(`[scheduler] catch-up: ${digestHour}:00 boundary run was missed — running now (시도 ${st.evening + 1}/${CATCHUP_MAX}).`);
        await bumpCatchUp("evening"); // 실행 **전에** 기록 — 실패해도 카운트가 올라가야 루프가 멈춘다
        await runEveningRoutine(); // backfills the midday분 too
      }
    }
    // 낮분 for the CURRENT window (label = its generation day), if its M시 has passed.
    const md = middayLabelDate();
    if (Date.now() >= slotBounds(md, "midday").end.getTime() && !(await hasMiddayFor(md))) {
      if (st.midday >= CATCHUP_MAX) {
        console.warn(`[scheduler] catch-up: midday run은 오늘 이미 ${st.midday}회 시도해 건너뜁니다.`);
      } else {
        console.log(`[scheduler] catch-up: midday run was missed — running now (시도 ${st.midday + 1}/${CATCHUP_MAX}).`);
        await bumpCatchUp("midday");
        await runMiddayRoutine();
      }
    }
  } catch (err) {
    console.error("[scheduler] catch-up failed:", err);
  }
}

/** 시황분석 daily batch: collect Fear&Greed + S5FI/NDFI + ADR once a day and
 *  store the snapshot. A single morning run (default 07시 KST) captures the US
 *  sources at their overnight end-of-day close and the Korean ADR at the prior
 *  session's close — every source at its freshest *settled* value. */
async function runMarketRoutine(): Promise<void> {
  try {
    const snap = await refreshMarketSnapshot();
    const ok = [snap.fearGreed && "F&G", snap.breadth.s5fi && "S5FI", snap.adr.kospi && "ADR"]
      .filter(Boolean)
      .join("+");
    console.log(`[scheduler] market snapshot: ${ok || "none"}${snap.errors.length ? ` (errors: ${snap.errors.length})` : ""}`);
  } catch (err) {
    console.error("[scheduler] market snapshot failed:", err);
  }
}

/**
 * Background schedulers. Phase 1 wires the collection loop. The analysis
 * pipeline (Phase 3) and the evening digest cron (Phase 4) hook in here.
 */
export function startSchedulers(): void {
  if (!hasDb) {
    console.warn("[scheduler] no DATABASE_URL — collection disabled (in-memory dev mode).");
    return;
  }
  const intervalMin = Math.max(1, Number(process.env.COLLECT_INTERVAL_MIN ?? 15) || 15);
  console.log(`[scheduler] collection every ${intervalMin}m`);

  const collectTick = async () => {
    try {
      const c = await collectAll();
      console.log(`[scheduler] collect: inserted=${c.inserted} errors=${c.errors}`);
    } catch (err) {
      console.error("[scheduler] collect failed:", err);
    }
  };
  const analyzeTick = async () => {
    if (hasLLM()) {
      // Re-read the saved filter model BEFORE the peak check: a stale "DeepSeek"
      // hint must not hold a Claude filter (no peak pricing) at 10~13·15~19시.
      await refreshAnalysisFilterProviderHint();
      if (shouldDeferAutomaticAnalysis()) {
        console.log("[scheduler] analyze deferred — DeepSeek 피크 시간(KST 10~13시·15~19시), 수집은 계속됩니다.");
      } else {
        await runScheduledAnalysis({ reason: "interval" });
      }
    } else {
      console.warn("[scheduler] no LLM configured — auto-analysis disabled (manual mode still works).");
    }
  };
  // Collection and analysis run side by side: a slow or stuck source fetch
  // (network trouble, 15s page timeouts × many items) must not hold the already
  // queued backlog. Fresh items are picked up by the next tick's analysis.
  // runScheduledAnalysis still skips while a previous batch is running.
  const tick = async () => {
    await Promise.all([collectTick(), analyzeTick()]);
  };

  // Kick once on boot, then on the interval (collect then analyze new articles).
  void tick();
  setInterval(tick, intervalMin * 60_000);

  // Digest crons (KST): midday (digest only) + evening (digest + sweep + memo).
  const digestHour = Number(process.env.DIGEST_HOUR ?? 7);
  const midHour = middayHour();
  cron.schedule(`0 ${midHour} * * *`, () => void runMiddayRoutine(), { timezone: "Asia/Seoul" });
  cron.schedule(`0 ${digestHour} * * *`, () => void runEveningRoutine(), { timezone: "Asia/Seoul" });
  console.log(`[scheduler] digest crons at ${midHour}:00 (낮) and ${digestHour}:00 (저녁+정리) KST`);
  // At the end of each peak window, drain oldest pending articles first. This
  // gives the 14시 digest a full off-peak hour after the 13시 drain and prevents
  // old items from being starved by newer arrivals.
  if (isAutomaticAnalysisPeakAvoidanceEnabled()) {
    const runOffPeakCatchUp = async () => {
      if (hasLLM()) await runScheduledAnalysis({ drain: true, reason: "off-peak drain" });
      await catchUpRoutines(digestHour);
    };
    cron.schedule("0 13,19 * * *", () => void runOffPeakCatchUp(), { timezone: "Asia/Seoul" });
    console.log("[scheduler] DeepSeek 선별일 때만 자동 분석이 KST 10~13·15~19시 대기(13:00/19:00 적체 처리) — Claude 선별이면 대기 없음");

    // Self-heal a missed digest on boot, but never create an expensive automatic
    // digest during peak. The 13시/19시 off-peak catch-up will retry it instead.
    // Load the saved filter model first: a Claude filter has no peak pricing.
    void (async () => {
      await refreshAnalysisFilterProviderHint();
      if (shouldDeferAutomaticAnalysis()) {
        console.log("[scheduler] digest boot catch-up deferred until the next off-peak drain.");
      } else {
        void catchUpRoutines(digestHour);
      }
    })();
  } else {
    console.log("[scheduler] automatic peak-price avoidance disabled (ANALYSIS_AVOID_PEAK=0).");
    void catchUpRoutines(digestHour);
  }

  // 시황분석 daily batch (KST). One run/day; refresh on boot if the stored
  // snapshot is missing or older than ~20h (covers a restart that skipped the cron).
  const marketHour = Number(process.env.MARKET_HOUR ?? 7);
  cron.schedule(`0 ${marketHour} * * *`, () => void runMarketRoutine(), { timezone: "Asia/Seoul" });
  console.log(`[scheduler] market snapshot cron at ${marketHour}:00 KST`);
  void (async () => {
    try {
      const snap = await getStoredSnapshot();
      const ageMs = snap ? Date.now() - new Date(snap.fetchedAt).getTime() : Infinity;
      const noHistory = !snap?.history || snap.history.fearGreed.length === 0;
      if (ageMs > 20 * 60 * 60_000 || noHistory) {
        console.log("[scheduler] market snapshot missing/stale/no-history on boot — collecting now.");
        await runMarketRoutine();
      }
    } catch (err) {
      console.error("[scheduler] market boot check failed:", err);
    }
  })();

}
