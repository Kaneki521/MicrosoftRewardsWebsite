// Shared shape of a run, read by the background (which writes it) and the popup
// (which only subscribes). Kept out of taskRun.ts so the popup bundle does not
// pull in the background's storage writers.

// The tasks a round can run. Kept as one list so every loop over "all tasks"
// (round records, result rows, retries, diagnostics) grows together.
export const TASK_KINDS = ['search', 'daily', 'claim', 'read', 'checkin', 'offers'] as const;

export type TaskKind = (typeof TASK_KINDS)[number];

// 一轮内的执行顺序。每日活动与领取积分共用一次看板访问，作为同一阶段。
// 先做短的、一次性任务，再做最长的搜索，最后做搜索之后的阅读。
export const TASK_STAGES: readonly (readonly TaskKind[])[] = [
    ['checkin'],
    ['offers'],
    ['daily', 'claim'],
    ['search'],
    ['read'],
];

// 把这一轮要做的任务排成有序阶段；同一阶段的多个任务一起启动（例如
// daily+claim），不同阶段必须等上一阶段收尾后才启动。
export function orderedTaskStages(kinds: TaskKind[]): TaskKind[][] {
    const wanted = new Set(kinds);
    return TASK_STAGES
        .map((stage) => stage.filter((kind) => wanted.has(kind)))
        .filter((stage) => stage.length > 0);
}

export type RunPhase = 'running' | 'stopping';

// What one task ended as. `running` only exists while the round is in flight.
// `not-needed` is a definite "nothing to do" (no claim card that can be pressed
// because the points are already claimed). `unconfirmed` is everything we cannot
// prove: a click that never answered, a page that timed out, a DOM we no longer
// recognise. Neither of those is a success, and neither is retried by the alarm.
export type TaskStatus = 'running' | 'completed' | 'not-needed' | 'failed' | 'unconfirmed' | 'cancelled' | 'not-started';

export interface TaskResult {
    status: TaskStatus;
    // Short, human-readable, and only set when we actually know the cause.
    reason?: string;
    // The round that wrote this result. The stored results hold each task's
    // most recent outcome, and a single-task retry replaces only its own row —
    // without the id the rows left over could be read as one round's work.
    runId?: number;
    // When this result was written. Missing on results stored before these
    // fields existed, which are shown without a time rather than a made-up one.
    at?: number;
    // Machine-readable cause, written only by the recognition layer
    // (a RecognitionCause value from rewardsRecognition) together with the
    // recognizer version that produced it. The pair is what lets a stored row
    // be classified without parsing its Chinese display text; a row without
    // these fields came from the background's timeout/interruption paths,
    // which are not recognizer output (A08).
    cause?: string;
    recognizerVersion?: number;
}

// What the background answers a start, a stop or a single-task retry with.
// `reason` is set on every refusal, in the popup's own wording, so a click that
// did nothing is explained instead of silently ignored.
export type CommandReceipt = { accepted: true } | { accepted: false; reason: string };

export interface TaskRunState {
    id: number;
    phase: RunPhase;
    // 本轮最初要做的任务，供“阅读是否需要等待搜索”这类判断使用。
    plannedKinds?: TaskKind[];
    // 尚未启动的任务阶段（有序）。持久化它是为了后台被回收后仍能从上一项
    // 收尾处继续，而不是重新并发启动整轮。
    queuedStages?: TaskKind[][];
    // 当前正在执行的阶段（通常一个任务；daily+claim 共用一个看板）。空数组表示
    // 上一阶段已收尾、可以启动下一阶段。
    activeKinds?: TaskKind[];
    // 单项签到重试：忽略当天已签记录，强制再提交一次。队列延迟启动后仍需保留
    // 这个意图，所以随轮次一起持久化。
    forceCheckin?: boolean;
    search: boolean;
    daily: boolean;
    claim: boolean;
    // Reading runs in the background against the Rewards mobile API, so it owns
    // no tab. Optional because records written before the task existed, and
    // tests that only care about the other tasks, have no such flag.
    read?: boolean;
    // 每日签到只发一次接口请求，不占标签页。可选原因同 read：旧记录没有这个标志。
    checkin?: boolean;
    // 「更多活动」打开 Rewards 的 earn 页并逐张打开活动卡片。它占用自己打开的
    // 那个 Rewards 标签页。可选原因同 read。
    offers?: boolean;
    // 本任务自己打开的 Rewards 标签页，也是它「已经开始」的证据：巡检与启动清理
    // 靠这个 id 关掉本轮的页面，而不是去关用户自己打开的 Rewards 页。
    offersTabId?: number;
    // 「更多活动」自己的期限：到这一刻还没收尾，就说明后台在等页面或等核对结果时
    // 被回收了。巡检与看门狗用它判中断；不要借用阅读的 readDeadline——两者没有
    // 关系，借用会让一个只跑更多活动的轮次永远等不到判据。
    offersDeadline?: number;
    // When the round started. The fallback deadline for a round whose dashboard
    // tab was never recorded (the create failed, or the worker died in the gap),
    // so a sweep cannot mistake a just-started round for an abandoned one.
    startedAt: number;
    // This round's own dashboard tab and the instant it must be gone. Recorded
    // when the tab is created so the durable sweep can tell this round's page
    // apart from a Rewards page the user has open themselves, and can settle the
    // round once its own page is past the deadline.
    dashboardTabId?: number;
    dashboardDeadline?: number;
    // Set as soon as the dashboard visit starts, before the tab exists. It is
    // the evidence that daily/claim actually began, used when a startup abandons
    // the round: a task with this flag keeps its attempt, one without it is
    // recorded as not-started and may be retried the same day.
    dashboardStartedAt?: number;
    // When the next search step is due, plus a wake-up allowance. Search has no
    // page of its own to be judged by, including when this round also opened the
    // dashboard, so without this an in-flight round whose worker died between
    // opening a tab and arming the next step would never be settled and would
    // block every later start.
    searchDeadline?: number;
    // The reading half's equivalent: when the next submission is due. A worker
    // killed between a submission and arming the next step leaves no page and
    // no timer behind, so the sweep uses this to settle the round.
    readDeadline?: number;
    // The search tabs this round opened, recorded as each is created. The
    // bing-result content script asks before navigating to the first organic
    // result; only a tab named here counts as this round's own, so a page that
    // merely carries the ?marAuto marker (a bookmark, a copied link, a leftover
    // tab from an earlier round) is refused.
    searchTabIds?: number[];
}

// Frozen when the round starts. Editing the search count, the gap or the close
// time while a round is running changes the next round, not this one.
export interface RunConfig {
    searches: number;
    timeout: number;
    closeTime: number;
    // 搜索结束后到阅读任务开始之间的等待秒数。旧轮次记录没有这个字段，
    // 读取时回退到默认值。
    readDelay?: number;
    // 每个活动页面打开后停留多少秒再关闭。旧轮次记录没有这个字段，读取时回退到默认值。
    offerLinger?: number;
}

export interface RunProgress {
    // Search tabs this round has opened. Not points earned.
    opened: number;
    total: number;
    isSearching: boolean;
}

export const EMPTY_PROGRESS: RunProgress = { opened: 0, total: 0, isSearching: false };

export type TaskAttempts = {
    search?: string;
    daily?: string;
    claim?: string;
    read?: string;
    checkin?: string;
    offers?: string;
};

// Which round recorded the attempt above. A round abandoned before the task
// actually started rolls its attempt back, so the same day's automatic check
// can retry work that was never done. Old installs have no mapping (and no
// rollback): the attempt stays, which is the old behaviour.
export type TaskAttemptRuns = Partial<Record<TaskKind, number>>;

// Safety cap: close the dashboard tab even if the content script never reports
// done (page failed to render the daily sets, message dropped, etc.). Also the
// hard bound on how long a round may stay unresolved: the durable sweep uses it
// to settle a round whose in-worker timers were lost with the service worker.
export const DASHBOARD_MAX_LIFETIME_MS = 90000;

export type TaskResults = Partial<Record<TaskKind, TaskResult>>;

export const RUN_KEY = 'taskRun';
export const STEP_KEY = 'taskStep';
export const CONFIG_KEY = 'taskConfig';
export const PROGRESS_KEY = 'taskProgress';
export const RESULTS_KEY = 'taskResults';
export const ATTEMPTS_KEY = 'taskAttempts';
export const ATTEMPT_RUNS_KEY = 'taskAttemptRuns';
// Navigation grants for the search tabs a round opened, keyed by tab id.
export const SEARCH_GRANTS_KEY = 'searchTabGrants';
export const MIGRATION_KEY = 'stateMigrationVersion';
export const LAST_RUN_KEY = 'taskLastRunId';

export const STATE_MIGRATION_VERSION = 1;

// When a run began. `startedAt` was added after the first release of the state
// model, so an older record only has its id, which is the same millisecond.
// A record with neither is treated as older than any session.
export function runStartedAt(run: Pick<TaskRunState, 'startedAt' | 'id'>): number {
    if (Number.isFinite(run.startedAt)) return run.startedAt;
    if (Number.isFinite(run.id)) return run.id;
    return 0;
}

// The one round the stored results may be spoken for as: the live round's id
// when there is one, else the newest round the rows themselves can name. Used
// to keep rows carried over from earlier rounds (a single-task retry keeps
// them) out of any "this round" claim, so results from different rounds cannot
// be stitched into one seemingly complete round.
export function roundReference(results: TaskResults, runId: number | null): number | null {
    if (runId != null) return runId;
    let latest: number | null = null;
    for (const kind of TASK_KINDS) {
        const id = results[kind]?.runId;
        if (id != null && (latest == null || id > latest)) latest = id;
    }
    return latest;
}

// Whether one stored row belongs to the round `roundReference` names. A row
// with no round mark predates the marking: it is the previous version's last
// round when nothing is marked (that version rewrote every row each round),
// and older than every marked row once one is.
export function belongsToRound(result: TaskResult, reference: number | null): boolean {
    return result.runId != null ? result.runId === reference : reference == null;
}
