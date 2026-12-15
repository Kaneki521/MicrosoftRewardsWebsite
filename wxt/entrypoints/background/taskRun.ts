import { getStorageItem, setStorageItem, setStorageItems } from '@/entrypoints/hooks/useStorage';
import { StorageValues } from '@/entrypoints/enums/storageValues';
import { READ_PROGRESS_KEY, type ReadRunProgress } from '@/entrypoints/utils/readTask';
import { ensureCleanupAlarm } from './cleanupAlarm';
import { logEvent } from '@/entrypoints/utils/debugLog';
import { refreshDailyBalance } from './readApi';
import {
    ATTEMPTS_KEY,
    ATTEMPT_RUNS_KEY,
    CONFIG_KEY,
    LAST_RUN_KEY,
    PROGRESS_KEY,
    RESULTS_KEY,
    RUN_KEY,
    SEARCH_GRANTS_KEY,
    STEP_KEY,
    TASK_KINDS,
    orderedTaskStages,
    runStartedAt,
    type CommandReceipt,
    type RunConfig,
    type RunPhase,
    type RunProgress,
    type TaskAttemptRuns,
    type TaskAttempts,
    type TaskKind,
    type TaskResult,
    type TaskResults,
    type TaskRunState,
    type TaskStatus,
} from '@/entrypoints/utils/runState';

export type { CommandReceipt, RunConfig, RunPhase, RunProgress, TaskKind, TaskResult, TaskResults, TaskRunState, TaskStatus };

let chain: Promise<void> = Promise.resolve();

// Startup cleanup holds this while it closes a previous session's run. A new
// round that would otherwise start in the gap (the daily alarm firing at
// launch) is refused and retried by handleStartup after the cleanup, so its
// alarms and tabs cannot be cleared by the cleanup meant for the old run.
let startupCleanup = false;

export function beginStartupCleanup(): void {
    startupCleanup = true;
}

export function endStartupCleanup(): void {
    startupCleanup = false;
}

// 一项任务收尾后由 dailySchedule 注册的“启动下一阶段”回调。放在这里是为了
// 避免 taskRun 反向依赖各执行器（会形成循环导入）。startupCleanup 期间不回调，
// 重启续跑由 handleStartup 自己决定下一项。
type RoundProgressHandler = (runId: number) => void;
let roundProgressHandler: RoundProgressHandler | undefined;

export function setRoundProgressHandler(handler: RoundProgressHandler): void {
    roundProgressHandler = handler;
}

function notifyRoundProgress(runId: number): void {
    if (startupCleanup || !roundProgressHandler) return;
    try {
        roundProgressHandler(runId);
    } catch {
        // 推进失败由巡检按期限收尾，不能把已经写好的 endRun 回滚。
    }
}

function enqueue<T>(operation: () => Promise<T>): Promise<T> {
    const run = chain.then(operation, operation);
    chain = run.then(() => {}, () => {});
    return run;
}

async function read(): Promise<TaskRunState | null> {
    return await getStorageItem<TaskRunState>(RUN_KEY, StorageValues.LOCAL);
}

async function write(state: TaskRunState | null): Promise<void> {
    await setStorageItem(RUN_KEY, state, StorageValues.LOCAL);
}

// Every result the background writes carries the round that produced it and
// the moment it was written, so the popup can tell a previous round's kept
// result (shown with its own time) apart from the current round's own rows.
function stamped(runId: number, result: TaskResult): TaskResult {
    return { ...result, runId, at: Date.now() };
}

export async function currentRun(): Promise<TaskRunState | null> {
    return enqueue(read);
}

// A browser restart kills the worker, its timers and its tab listeners, but the
// local run record survives. Leaving it as `running` makes the next automatic
// start join a round whose tabs are already gone. The record is closed here and
// the tasks that were still in flight are marked unconfirmed — not resumed.
//
// With `options`, the caller says which round it means to abandon and which
// session it is: a round started during the current startup is left alone, and
// a task that never began is recorded as `not-started` instead of `unconfirmed`.
// Its attempt is rolled back when this round recorded it, so the same day's
// automatic check can try the work that never happened.
export interface AbandonOptions {
    runId?: number;
    sessionStartedAt?: number;
}

export function abandonRun(reason: string, options?: AbandonOptions): Promise<void> {
    return enqueue(async () => {
        const state = await read();
        if (!state) return;
        // The round may have been replaced between the caller's read and this
        // queued write. Only the round it named may be abandoned.
        if (options?.runId != null && state.id !== options.runId) return;
        // A round that began in this session is not a leftover from the last
        // one; the startup flow must not kill it.
        if (options?.sessionStartedAt != null && runStartedAt(state) >= options.sessionStartedAt) return;

        const results = (await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL)) ?? {};
        const attempts = options ? (await getStorageItem<TaskAttempts>(ATTEMPTS_KEY, StorageValues.LOCAL)) ?? {} : null;
        const attemptRuns = options ? (await getStorageItem<TaskAttemptRuns>(ATTEMPT_RUNS_KEY, StorageValues.LOCAL)) ?? {} : null;
        const progress = options ? await getStorageItem<RunProgress>(PROGRESS_KEY, StorageValues.LOCAL) : null;
        const step = options ? (await getStorageItem<number>(STEP_KEY, StorageValues.LOCAL)) ?? 0 : 0;
        const readProgress = options ? await getStorageItem<ReadRunProgress>(READ_PROGRESS_KEY, StorageValues.LOCAL) : null;
        let rolledBack = false;

        for (const kind of TASK_KINDS) {
            if (!state[kind]) continue;
            const current = results[kind];
            if (current && current.status !== 'running') continue;
            const started = options ? taskHadStarted(kind, state, progress, step, readProgress) : true;
            results[kind] = stamped(state.id, started
                ? { status: 'unconfirmed', reason }
                : { status: 'not-started', reason: '浏览器已重启，任务未开始' });
            // Only an attempt this round wrote may be revoked: an earlier
            // round's real attempt today must survive a later empty start.
            if (!started && attempts && attemptRuns && attemptRuns[kind] === state.id) {
                delete attempts[kind];
                delete attemptRuns[kind];
                rolledBack = true;
            }
        }
        await setStorageItem(RESULTS_KEY, results, StorageValues.LOCAL);
        if (rolledBack && attempts && attemptRuns) {
            await setStorageItems({ [ATTEMPTS_KEY]: attempts, [ATTEMPT_RUNS_KEY]: attemptRuns }, StorageValues.LOCAL);
        }
        const searchProgress = await getStorageItem<RunProgress>(PROGRESS_KEY, StorageValues.LOCAL);
        if (searchProgress?.isSearching) {
            await setStorageItem(PROGRESS_KEY, { ...searchProgress, isSearching: false }, StorageValues.LOCAL);
        }
        // The round's tabs died with the restart too, so their grants point at
        // nothing — and tab ids do not survive a restart, so a leftover grant
        // could name a tab the new session reuses for something else.
        await setStorageItem(SEARCH_GRANTS_KEY, {}, StorageValues.LOCAL);
        await write(null);
    });
}

// Positive evidence that a task actually began. A round abandoned milliseconds
// after it started has none of these: step 0, no search tab, no dashboard tab,
// no reading progress for this round.
function taskHadStarted(
    kind: TaskKind,
    state: TaskRunState,
    progress: RunProgress | null,
    step: number,
    readProgress: ReadRunProgress | null
): boolean {
    switch (kind) {
        case 'search':
            return step > 0 || (progress?.opened ?? 0) > 0 || (state.searchTabIds?.length ?? 0) > 0;
        case 'daily':
        case 'claim':
            return state.dashboardStartedAt != null || state.dashboardTabId != null;
        case 'read':
            return readProgress?.runId === state.id;
        case 'offers':
            // 本任务自己打开的 Rewards 标签页就是「已开始」的证据。
            return state.offersTabId != null;
        case 'checkin':
            // 签到只有一次请求，没有分步记录可以当作“已开始”的证据。真的发出去了
            // 就会落下结果，这里只会走到“还没开始就已经被放弃”的情况——按未执行
            // 处理并回滚当天尝试，让后续检查还能重来。
            return false;
    }
}

async function stepIsFree(runId: number, step: number, kind: TaskKind): Promise<boolean> {
    const state = await read();
    if (!state || state.id !== runId || state.phase !== 'running' || !state[kind]) return false;
    const taken = (await getStorageItem<number>(STEP_KEY, StorageValues.LOCAL)) ?? 0;
    return taken < step;
}

// Claims the step. Returns false when this step was already taken, or the round
// was stopped or replaced while this one waited. The timer and the backstop
// alarm both call it; the second call loses.
export function claimStep(runId: number, step: number, kind: TaskKind): Promise<boolean> {
    return enqueue(async () => {
        if (!(await stepIsFree(runId, step, kind))) return false;
        await setStorageItem(STEP_KEY, step, StorageValues.LOCAL);
        return true;
    });
}

// One round at a time. A second start while a round is running or still stopping
// joins that round instead of opening another search and another dashboard.
export function beginRun(
    kinds: TaskKind[],
    config: RunConfig,
    options: { forceCheckin?: boolean } = {}
): Promise<{ id: number; started: boolean }> {
    return enqueue(async () => {
        if (startupCleanup) return { id: 0, started: false };
        const state = await read();
        if (state) return { id: state.id, started: false };
        // A round that ends and another that starts inside the same millisecond —
        // including across a worker restart — must not share an id, or a late
        // result from the first would be accepted as the second's.
        const previous = (await getStorageItem<number>(LAST_RUN_KEY, StorageValues.LOCAL)) ?? 0;
        const id = Math.max(Date.now(), previous + 1);
        await setStorageItem(LAST_RUN_KEY, id, StorageValues.LOCAL);
        // The stored results are each task's most recent outcome, not this
        // round's scratchpad. A single-task retry starts a round that runs only
        // one task, and the others keep their last result — stamped with the
        // round and time it came from — instead of being wiped by the new round.
        // A row still `running` belongs to a round whose record is already gone
        // (this beginRun only runs then): no result ever settled it, so it is
        // dropped rather than shown as in flight for a round that no longer
        // exists.
        const earlier = (await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL)) ?? {};
        const results: TaskResults = {};
        for (const kind of TASK_KINDS) {
            if (kinds.includes(kind)) continue;
            const kept = earlier[kind];
            if (kept && kept.status !== 'running') results[kind] = kept;
        }
        for (const kind of kinds) results[kind] = { status: 'running', runId: id };
        await write({
            id,
            phase: 'running',
            search: kinds.includes('search'),
            daily: kinds.includes('daily'),
            claim: kinds.includes('claim'),
            read: kinds.includes('read'),
            checkin: kinds.includes('checkin'),
            offers: kinds.includes('offers'),
            plannedKinds: [...kinds],
            queuedStages: orderedTaskStages(kinds),
            activeKinds: [],
            forceCheckin: options.forceCheckin === true,
            startedAt: Date.now(),
        });
        await setStorageItems({
            [STEP_KEY]: 0,
            [CONFIG_KEY]: config,
            [PROGRESS_KEY]: { opened: 0, total: config.searches, isSearching: kinds.includes('search') },
            [RESULTS_KEY]: results,
        }, StorageValues.LOCAL);
        // 阅读、更多活动与签到都可能在没有页面可判读的情况下等网络回调；后台被
        // 回收时只有巡检能替它们收尾，所以任何包含它们的轮次一建立就把巡检挂上，
        // 而不是等各个执行器走到自己那一步再挂（那一步可能永远到不了）。
        if (kinds.includes('read') || kinds.includes('offers') || kinds.includes('checkin')) {
            await ensureCleanupAlarm().catch(() => {});
        }
        void logEvent('round', 'round.start', {
            runId: id,
            d: { kinds: kinds.join('+'), searches: config.searches, closeTime: config.closeTime },
        });
        return { id, started: true };
    });
}

// Marks the round as stopping and drops the kind that just finished. The record
// stays until every kind has finished, so the button can say "正在停止…" and a
// new start cannot slip in while cleanup is still closing this round's tabs.
export function endRun(runId: number, kind: TaskKind): Promise<void> {
    return enqueue(async () => {
        const state = await read();
        if (!state || state.id !== runId) return;
        // 幂等：同一任务重复收尾不能再写一次 round.task.end，更不能重复推进下一项。
        if (!state[kind]) return;
        state[kind] = false;
        if (state.activeKinds?.includes(kind) && !state.activeKinds.some((active) => state[active])) {
            state.activeKinds = [];
        }
        if (!state.search && !state.daily && !state.claim && !state.read && !state.checkin && !state.offers) {
            await write(null);
            void logEvent('round', 'round.end', { runId, d: { lastKind: kind } });
            // 这一轮全部结束：刷新一次账号总分，供「今日积分」统计收尾。
            // 失败不影响任何结果（未授权、网络问题都会被吞掉）。
            void refreshDailyBalance();
        } else {
            await write(state);
            void logEvent('round', 'round.task.end', { runId, d: { kind } });
            notifyRoundProgress(runId);
        }
    });
}

// 原子地取出下一个阶段并把它标成当前阶段。同一时刻只有一个调用能取到；
// 上一阶段没结束、轮次正在停止、队列为空时都返回 null。
export function claimNextStage(runId: number): Promise<TaskKind[] | null> {
    return enqueue(async () => {
        const state = await read();
        if (!state || state.id !== runId || state.phase !== 'running') return null;
        if (!state.queuedStages) {
            const planned = TASK_KINDS.filter((kind) => state[kind]);
            state.plannedKinds ??= planned;
            state.queuedStages = orderedTaskStages(planned);
        }
        if ((state.activeKinds?.length ?? 0) > 0 && state.activeKinds!.some((kind) => state[kind])) return null;

        let stage: TaskKind[] | undefined;
        const take = (): TaskKind[] | undefined => {
            while (state.queuedStages!.length > 0) {
                const next = state.queuedStages!.shift()!;
                if (next.some((kind) => state[kind])) return next;
            }
            return undefined;
        };
        stage = take();
        // 兼容旧记录或队列被异常截断的情况：剩余标记还在但没有阶段可取时，
        // 按固定顺序重建一次，避免轮次永远停在“没有当前任务”的空档。
        if (!stage) {
            const remaining = TASK_KINDS.filter((kind) => state[kind]);
            if (remaining.length > 0) {
                state.queuedStages = orderedTaskStages(remaining);
                stage = take();
            }
        }
        if (!stage) {
            await write(state);
            return null;
        }
        state.activeKinds = [...stage];
        await write(state);
        return [...stage];
    });
}

// 当前正在执行的阶段。供启动续跑判断该恢复哪一项。
export async function currentStage(runId: number): Promise<TaskKind[] | null> {
    const state = await currentRun();
    if (!state || state.id !== runId) return null;
    return state.activeKinds && state.activeKinds.length > 0 ? [...state.activeKinds] : null;
}

export function requestStop(): Promise<number | null> {
    return enqueue(async () => {
        const state = await read();
        if (!state || state.phase === 'stopping') return state?.id ?? null;
        state.phase = 'stopping';
        // 停止后不再启动队列里的任何后续阶段。
        state.queuedStages = [];
        state.activeKinds = [];
        await write(state);
        const progress = await getStorageItem<RunProgress>(PROGRESS_KEY, StorageValues.LOCAL);
        if (progress) {
            await setStorageItem(PROGRESS_KEY, { ...progress, isSearching: false }, StorageValues.LOCAL);
        }
        return state.id;
    });
}

// Writes one task's outcome, but only for the round that is still the current
// one. A dashboardDone that arrives after the next round has started — or after
// this one was replaced — must not overwrite the new round's record.
export function recordResult(runId: number, kind: TaskKind, result: TaskResult): Promise<boolean> {
    return enqueue(async () => {
        const state = await read();
        if (!state || state.id !== runId) return false;
        const results = (await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL)) ?? {};
        if (results[kind]?.status && results[kind]?.status !== 'running') return false;
        results[kind] = stamped(runId, result);
        await setStorageItem(RESULTS_KEY, results, StorageValues.LOCAL);
        void logEvent('task', 'task.result', {
            runId,
            d: { kind, status: result.status, reason: (result.reason ?? '').slice(0, 60) },
        });
        return true;
    });
}

// Anything still `running` when its part of the round ends without a report.
// A kind this round never started has no result and a false flag. Treating that
// absence as unresolved would record it as cancelled, and the popup would list
// the task and offer a retry for work that did not run.
export function settleUnresolved(runId: number, kinds: TaskKind[], result: TaskResult): Promise<void> {
    return enqueue(async () => {
        const state = await read();
        if (!state || state.id !== runId) return;
        const results = (await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL)) ?? {};
        let changed = false;
        for (const kind of kinds) {
            if (!state[kind]) continue;
            const current = results[kind];
            if (current && current.status !== 'running') continue;
            results[kind] = stamped(runId, result);
            changed = true;
        }
        if (changed) await setStorageItem(RESULTS_KEY, results, StorageValues.LOCAL);
    });
}

export async function isRunStopping(runId: number): Promise<boolean> {
    const state = await currentRun();
    return state?.id === runId && state.phase === 'stopping';
}

export function noteAttempt(kind: TaskKind, dateId: string, runId?: number): Promise<void> {
    return enqueue(async () => {
        const attempts = (await getStorageItem<TaskAttempts>(ATTEMPTS_KEY, StorageValues.LOCAL)) ?? {};
        attempts[kind] = dateId;
        if (runId == null) {
            await setStorageItem(ATTEMPTS_KEY, attempts, StorageValues.LOCAL);
            return;
        }
        const attemptRuns = (await getStorageItem<TaskAttemptRuns>(ATTEMPT_RUNS_KEY, StorageValues.LOCAL)) ?? {};
        attemptRuns[kind] = runId;
        await setStorageItems({ [ATTEMPTS_KEY]: attempts, [ATTEMPT_RUNS_KEY]: attemptRuns }, StorageValues.LOCAL);
    });
}

export async function readAttempts(): Promise<TaskAttempts> {
    return (await getStorageItem<TaskAttempts>(ATTEMPTS_KEY, StorageValues.LOCAL)) ?? {};
}

// Takes back the "tried today" mark a round wrote for one task. Used when the
// failure was the environment, not the task: a browser that had no window yet
// never ran a search or a dashboard visit, and burning the day's automatic
// attempt on that would leave the work undone until tomorrow. Only this round's
// own mark is withdrawn — an earlier round's real attempt today survives.
export function revokeAttempt(runId: number, kind: TaskKind, today: string): Promise<void> {
    return enqueue(async () => {
        const attempts = (await getStorageItem<TaskAttempts>(ATTEMPTS_KEY, StorageValues.LOCAL)) ?? {};
        if (attempts[kind] !== today) return;
        const attemptRuns = (await getStorageItem<TaskAttemptRuns>(ATTEMPT_RUNS_KEY, StorageValues.LOCAL)) ?? {};
        if (attemptRuns[kind] !== runId) return;
        delete attempts[kind];
        delete attemptRuns[kind];
        await setStorageItems({ [ATTEMPTS_KEY]: attempts, [ATTEMPT_RUNS_KEY]: attemptRuns }, StorageValues.LOCAL);
    });
}

export async function readProgress(): Promise<RunProgress | null> {
    return await getStorageItem<RunProgress>(PROGRESS_KEY, StorageValues.LOCAL);
}

export function writeProgress(progress: RunProgress): Promise<void> {
    return enqueue(async () => {
        await setStorageItem(PROGRESS_KEY, progress, StorageValues.LOCAL);
    });
}

// The check and the write have to be one queued operation. Checking for the
// round and then queueing the write separately leaves a gap: a stop or a new
// round can land in it, and the stale step then overwrites the new round's
// count. Returns false when this step no longer belongs to a live round, so the
// caller knows not to schedule the next one.
export function writeProgressIfRunning(runId: number, progress: RunProgress): Promise<boolean> {
    return enqueue(async () => {
        const state = await read();
        if (!state || state.id !== runId || state.phase !== 'running' || !state.search) return false;
        await setStorageItem(PROGRESS_KEY, progress, StorageValues.LOCAL);
        return true;
    });
}

// Marks that this round's dashboard visit actually started. Recorded before the
// tab is created, so a startup that lands between the create and the tab id
// still sees the task as begun and keeps its attempt.
export function noteDashboardStart(runId: number): Promise<void> {
    return enqueue(async () => {
        const state = await read();
        if (!state || state.id !== runId || state.phase !== 'running') return;
        await write({ ...state, dashboardStartedAt: Date.now() });
    });
}

// Remembers which tab this round's dashboard opened, and when it must be gone.
// The durable sweep needs both to settle the round after a worker restart: it
// must not mistake a Rewards page the user opened themselves for ours, and it
// must not conclude anything before this round's own deadline.
export function noteDashboardTab(runId: number, tabId: number, deadline: number): Promise<void> {
    return enqueue(async () => {
        const state = await read();
        if (!state || state.id !== runId) return;
        await write({ ...state, dashboardTabId: tabId, dashboardDeadline: deadline });
    });
}

// 记录「更多活动」自己打开的 Rewards 标签页。它同时是「这项任务已经开始」的
// 证据：启动清理据此保留当天尝试，巡检据此关闭本轮自己的页面。
export function noteOffersTab(runId: number, tabId: number): Promise<void> {
    return enqueue(async () => {
        const state = await read();
        if (!state || state.id !== runId) return;
        await write({ ...state, offersTabId: tabId });
    });
}

// 「更多活动」的下一个到期时刻。它每一步都把期限往后推：等页面、点击、停留、
// 核对各有一段，最后一段超时还没收尾就由巡检或看门狗判中断。
export function noteOffersDeadline(runId: number, deadline: number): Promise<void> {
    return enqueue(async () => {
        const state = await read();
        if (!state || state.id !== runId) return;
        await write({ ...state, offersDeadline: deadline });
    });
}

// 只把期限往后推，绝不缩短。内容脚本的进度消息用它：那时后台还在等结果，
// 剩余等待比整轮期限短，直接覆盖会把期限提前、把自己判成中断。
export function extendOffersDeadline(runId: number, deadline: number): Promise<void> {
    return enqueue(async () => {
        const state = await read();
        if (!state || state.id !== runId) return;
        if ((state.offersDeadline ?? 0) >= deadline) return;
        await write({ ...state, offersDeadline: deadline });
    });
}

// The search half's equivalent: the instant after which a round that is still
// waiting for its next step is abandoned rather than in flight. A gap plus the
// platform's alarm floor is the normal wait; anything well past it means the
// worker died before arming the next step, and nothing else would ever end it.
export function noteSearchDeadline(runId: number, deadline: number): Promise<void> {
    return enqueue(async () => {
        const state = await read();
        if (!state || state.id !== runId) return;
        await write({ ...state, searchDeadline: deadline });
    });
}

// The reading half's equivalent of noteSearchDeadline. Reading opens no page,
// so this deadline is the only thing a sweep after a worker restart can judge
// an in-flight read by; without it the record would block every later start.
export function noteReadDeadline(runId: number, deadline: number): Promise<void> {
    return enqueue(async () => {
        const state = await read();
        if (!state || state.id !== runId) return;
        await write({ ...state, readDeadline: deadline });
    });
}

// The search half's own tab list, the mirror of the dashboard's single tab
// above. Only a tab named here is later allowed to leave the results page, so
// a page that merely carries the ?marAuto marker cannot ask its way into a
// navigation. Naming the tab also grants the navigation, in a store that
// outlives the round: the last step finishes the round the moment its tab
// opens, while the tab only asks seconds later, so a grant held by the run
// record would refuse the last tab of every round — the only tab of a
// one-search round included.
export function noteSearchTab(runId: number, tabId: number): Promise<void> {
    return enqueue(async () => {
        const state = await read();
        // A stopping round refuses the naming — the same guard claimStep and
        // writeProgressIfRunning use. A tab can be created while the round was
        // still running but named only after a stop landed, past the stop's own
        // revocation; the grant it would gain must not outlive the record as a
        // leftover the ask would honour long after the stop. The unnamed tab
        // is harmless: without a grant its ask is refused, and the tab itself
        // is still registered for the durable sweep.
        if (!state || state.id !== runId || state.phase !== 'running') return;
        if (state.searchTabIds?.includes(tabId)) return;
        await write({ ...state, searchTabIds: [...(state.searchTabIds ?? []), tabId] });
        const grants = await readSearchGrants();
        await setStorageItem(SEARCH_GRANTS_KEY, { ...grants, [String(tabId)]: runId }, StorageValues.LOCAL);
    });
}

// Which tab may leave the results page, and which round said so. The id is
// what scopes a revocation: a stop ends exactly its own round's grants and
// cannot touch whatever round is current now.
export type SearchTabGrants = Record<string, number>;

export async function readSearchGrants(): Promise<SearchTabGrants> {
    return (await getStorageItem<SearchTabGrants>(SEARCH_GRANTS_KEY, StorageValues.LOCAL)) ?? {};
}

// Startup cleanup for grants: a grant names the round that issued it, so one
// from an earlier session can be dropped without touching a round the daily
// alarm started during this startup. Old tab ids do not survive a restart and
// may be reused, so a leftover grant must not outlive the session.
export function clearSearchGrantsBefore(sessionStartedAt: number): Promise<void> {
    return enqueue(async () => {
        const grants = await readSearchGrants();
        const kept = Object.fromEntries(
            Object.entries(grants).filter(([, runId]) => runId >= sessionStartedAt)
        );
        await setStorageItem(SEARCH_GRANTS_KEY, kept, StorageValues.LOCAL);
    });
}

// A stop, or the search toggle turned off, revokes what that round granted.
export function revokeSearchGrants(runId: number): Promise<void> {
    return enqueue(async () => {
        const grants = await readSearchGrants();
        const kept = Object.fromEntries(Object.entries(grants).filter(([, id]) => id !== runId));
        await setStorageItem(SEARCH_GRANTS_KEY, kept, StorageValues.LOCAL);
    });
}

// Every grant at once. Used when no round holds the search half — the toggle
// was turned off after a round already finished — and after a restart, where
// the tab ids the grants name no longer exist.
export function clearSearchGrants(): Promise<void> {
    return enqueue(async () => {
        await setStorageItem(SEARCH_GRANTS_KEY, {}, StorageValues.LOCAL);
    });
}

export async function readConfig(): Promise<RunConfig | null> {
    return await getStorageItem<RunConfig>(CONFIG_KEY, StorageValues.LOCAL);
}
