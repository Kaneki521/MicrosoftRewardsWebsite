import { storage } from '#imports';
import { browser } from 'wxt/browser';
import { getStorageItems, setStorageItems } from '@/entrypoints/hooks/useStorage';
import { StorageValues } from '@/entrypoints/enums/storageValues';
import { DEFAULTS, clampSetting } from '@/entrypoints/utils/settings';
import { localDateId } from '@/entrypoints/utils/localDate';
import { setBadgeText } from '@/entrypoints/utils/browserAction';
import { MIGRATION_KEY, STATE_MIGRATION_VERSION, TASK_KINDS, runStartedAt, type CommandReceipt, type RunConfig, type TaskKind, type TaskResult } from '@/entrypoints/utils/runState';
import { openDailyRewards } from './dailyRewards';
import { finishSearch, startSearches, stopSearches } from './searchRunner';
import { finishRead, startReading, stopReading } from './readRunner';
import { finishCheckin, startCheckin } from './checkinRunner';
import { finishOffers, openOffers } from './offersRunner';
import { clearTrackedTabsBefore } from './tabCleanup';
import { abandonRun, beginRun, beginStartupCleanup, clearSearchGrantsBefore, currentRun, endRun, endStartupCleanup, noteAttempt, readAttempts, recordResult, requestStop, revokeAttempt, revokeSearchGrants, settleUnresolved } from './taskRun';
import { migrateRunState } from './stateMigration';
import { NO_WINDOW_REASON, isWindowUnavailableError, probeNormalWindow } from './tabWindow';

const DAILY_CHECK_ALARM = 'dailyCheck';
// Fallback session boundary when `performance.timeOrigin` is unavailable.
// Captured when this worker's module loads, before any round it can start.
const WORKER_STARTED_AT = Date.now();
// onStartup only fires when the browser actually launches, so a long-lived
// session that never restarts across a day boundary used to miss the
// once-per-day gate below entirely. This alarm re-runs that gate periodically
// so the day rollover is caught without needing a restart.
const DAILY_CHECK_PERIOD_MINUTES = 360;

interface RoundPlan {
    config: RunConfig;
    wantsSearch: boolean;
    wantsDaily: boolean;
    wantsClaim: boolean;
    wantsRead: boolean;
    wantsCheckin: boolean;
    wantsOffers: boolean;
}

// What a round would run, from the user's settings. Shared by the button and
// the automatic trigger so both honour the same task toggles; only the
// automatic path also requires autoRunEnabled.
async function planRound(): Promise<RoundPlan> {
    const s = await getStorageItems(
        ['searches', 'timeout', 'closeTime', 'readDelay', 'active', 'autoDaily', 'claimPoints', 'autoRead', 'autoCheckin', 'autoOffers', 'offerLinger'],
        StorageValues.SYNC
    );
    const searches = clampSetting('searches', s.searches);
    return {
        config: {
            searches,
            timeout: clampSetting('timeout', s.timeout),
            closeTime: clampSetting('closeTime', s.closeTime),
            readDelay: clampSetting('readDelay', s.readDelay),
            offerLinger: clampSetting('offerLinger', s.offerLinger),
        },
        wantsSearch: (s.active ?? DEFAULTS.active) && searches > 0,
        wantsDaily: s.autoDaily ?? DEFAULTS.autoDaily,
        wantsClaim: s.claimPoints ?? DEFAULTS.claimPoints,
        wantsRead: s.autoRead ?? DEFAULTS.autoRead,
        wantsCheckin: s.autoCheckin ?? DEFAULTS.autoCheckin,
        wantsOffers: s.autoOffers ?? DEFAULTS.autoOffers,
    };
}

function kindsOf(plan: RoundPlan, only?: TaskKind[]): TaskKind[] {
    const kinds: TaskKind[] = [];
    if (plan.wantsSearch && (!only || only.includes('search'))) kinds.push('search');
    if (plan.wantsDaily && (!only || only.includes('daily'))) kinds.push('daily');
    if (plan.wantsClaim && (!only || only.includes('claim'))) kinds.push('claim');
    if (plan.wantsRead && (!only || only.includes('read'))) kinds.push('read');
    if (plan.wantsCheckin && (!only || only.includes('checkin'))) kinds.push('checkin');
    if (plan.wantsOffers && (!only || only.includes('offers'))) kinds.push('offers');
    return kinds;
}

export interface RunOptions {
    // Set by the popup button and by "retry this task". The daily alarm and
    // startup do not set it: they skip a task that was already attempted today,
    // whatever that attempt's result was.
    manual?: boolean;
    // Restricts the round to one task. Used by the per-result retry, so a failed
    // claim does not re-run a search that already finished.
    only?: TaskKind[];
}

// Runs the tasks the user has selected, and answers with a receipt: accepted
// once the round has started, or the reason it was refused. The dashboard visit
// (daily cards and claim share one tab) and the searches start together and
// neither waits on the other: a dashboard that fails must not block the
// searches.
export async function runRewards(options: RunOptions = {}): Promise<CommandReceipt> {
    let plan: RoundPlan;
    try {
        plan = await planRound();
    } catch {
        // Without the settings there is no round to run, and a click that
        // silently did nothing reads as a broken button.
        return { accepted: false, reason: '设置读取失败，请重试' };
    }
    const kinds = kindsOf(plan, options.only);
    if (kinds.length === 0) {
        // `only` is the per-result retry: the task it names is switched off
        // now, and the retry says so instead of silently doing nothing — or
        // switching the task back on by itself.
        return { accepted: false, reason: options.only ? '该任务已关闭，请在设置中开启' : '请在设置中选择至少一项任务' };
    }

    const today = localDateId();
    const attempts = options.manual ? {} : await readAttempts();
    const pending = kinds.filter((kind) => attempts[kind] !== today);
    if (pending.length === 0) return { accepted: false, reason: '今日已尝试' };

    // A second click, or the daily alarm overlapping the button, opens no other
    // search and no other dashboard: that round is still in flight, and the
    // request is refused with that reason.
    const run = await beginRun(pending, plan.config);
    if (!run.started) return { accepted: false, reason: '已有任务运行中' };

    // 浏览器刚启动时，worker 可能先于第一个窗口就绪被唤醒。探测到普通窗口就把
    // 新标签明确落进去；探测不到（或没有 windows API）就按原来的方式创建，让
    // create 自己报错 —— 真正的"没有窗口"由它发现，再按下方的环境问题处理，
    // 免得凭一次探测就否掉整轮。
    const probe = await probeNormalWindow();
    const windowId = probe.known ? probe.windowId : undefined;

    // Record the attempt before any tab opens. A crash after this point still
    // counts as "tried today", so the six-hour alarm does not start a second
    // round. A failure, a cancel and an unconfirmed result are all attempts.
    // A write that fails here settles the round it just armed before the
    // refusal: the run record and its `running` results would otherwise
    // survive it and block every later start, while the click answered with a
    // generic refusal that names nothing.
    try {
        for (const kind of pending) await noteAttempt(kind, today, run.id);
    } catch {
        // Each cleanup step runs on its own: a settling write that fails must not
        // keep the flag reset or the end-of-run below from running, or the record
        // this round just armed would block every later start. The refusal is
        // returned whatever the cleanup managed to do.
        await settleUnresolved(run.id, pending, { status: 'failed', reason: '未能记录任务尝试' }).catch(() => {});
        // beginRun armed the search flag together with the round, so this refused
        // start has to clear it through the same reset every other search ending
        // uses — otherwise the popup keeps claiming a search is in flight until
        // the next round overwrites the progress.
        await stopSearches().catch(() => {});
        for (const kind of pending) await endRun(run.id, kind).catch(() => {});
        return { accepted: false, reason: '任务启动失败，请重试' };
    }

    const wantsDashboard = pending.includes('daily') || pending.includes('claim');
    if (wantsDashboard) {
        void openDailyRewards(run.id, {
            doDailySet: pending.includes('daily'),
            doClaim: pending.includes('claim'),
        }, windowId).catch((error: unknown) => failDashboard(run.id, pending, error));
    }
    if (pending.includes('search')) {
        // The caller is fire-and-forget (an alarm, a startup or a message
        // handler), so an unhandled rejection here would leave the search result
        // `running` and the run record blocking every later start. The dashboard
        // half is already independent, so only this task is settled — through
        // the same end step as every other search ending, so the flag, the
        // badge and any alarm this round armed are cleared too.
        try {
            await startSearches(run.id, plan.config, windowId);
        } catch (error) {
            await finishSearch(run.id, { status: 'failed', reason: reasonOf(error) });
        }
    }
    if (pending.includes('read')) {
        // 搜索也选中时，阅读不跟着一起起跑：它由 finishSearch 在搜索收尾后
        // 按时钟安排（等待时间来自本轮冻结配置）。没有搜索任务时没有可等的
        // 结束点，直接开始阅读。
        if (!pending.includes('search')) {
            // 不 await：阅读要访问网络并跨多步执行，本轮启动的收据不该等它。
            // 异常通过它自己的收尾写入结果，否则轮次记录会一直占着锁。
            void startReading(run.id).catch((error: unknown) =>
                finishRead(run.id, { status: 'failed', reason: reasonOf(error) })
            );
        }
    }
    if (pending.includes('checkin')) {
        // 签到是一次接口请求，不占标签页、不等搜索，轮次一开始就能发。
        // 单项重试（only=['checkin']）是用户明确要求再签一次，忽略「今天已签」。
        const forceCheckin = options.manual === true && options.only?.length === 1 && options.only[0] === 'checkin';
        void startCheckin(run.id, { force: forceCheckin }).catch((error: unknown) =>
            finishCheckin(run.id, { status: 'failed', reason: reasonOf(error) })
        );
    }
    if (pending.includes('offers')) {
        // 更多活动自己开一个 Rewards 页、逐张点卡片；停留计时与关页都由它负责。
        // 单项重试（only=['offers']）同样走这里，会重新打开页面并只点未完成的卡片。
        void openOffers(run.id, plan.config.offerLinger ?? DEFAULTS.offerLinger, windowId).catch((error: unknown) =>
            finishOffers(run.id, { status: 'failed', reason: reasonOf(error) })
        );
    }
    return { accepted: true };
}

async function failDashboard(runId: number, pending: TaskKind[], error: unknown): Promise<void> {
    // 浏览器还没有窗口不是任务的失败：撤掉本轮写下的"今日已尝试"，让当天后续的
    // 自动检查还能重跑；原因也换成能看懂的说法，而不是浏览器的原话。
    const environmental = isWindowUnavailableError(error);
    const today = localDateId();
    const result: TaskResult = { status: 'failed', reason: environmental ? NO_WINDOW_REASON : reasonOf(error) };
    for (const kind of pending) {
        if (kind === 'search' || kind === 'read') continue;
        await recordResult(runId, kind, result);
        if (environmental) await revokeAttempt(runId, kind, today).catch(() => {});
        await endRun(runId, kind);
    }
}

function reasonOf(error: unknown): string {
    if (error instanceof Error && error.message) return error.message;
    return '未能打开每日活动页面';
}

// Stops the searches and the dashboard visit of this round, and answers with a
// receipt like a start does. The daily toggles are left as the user set them.
// Closing "每日自动执行" does not come through here — that only stops future
// automatic starts.
export async function stopRewards(): Promise<CommandReceipt> {
    const runId = await requestStop();
    await stopSearches();
    // Reading owns no tab; its alarms and short timer are what "stop" has to
    // clear. A step already sent cannot be undone, but no further one starts.
    await stopReading();
    // Nothing is running, or the round ended between the click and here: the
    // stop is refused with that reason instead of being dropped.
    if (runId == null) return { accepted: false, reason: '当前没有运行中的任务' };
    const run = await currentRun();
    if (!run || run.id !== runId) return { accepted: false, reason: '当前没有运行中的任务' };
    // Only the kinds this round started. settleUnresolved ignores the rest, and
    // naming them here keeps a stop from being read as "cancel every task".
    const started: TaskKind[] = TASK_KINDS.filter((kind) => run[kind]);
    const cancelled: TaskResult = { status: 'cancelled', reason: '已停止' };
    await settleUnresolved(runId, started, cancelled);
    // A stopped round's tabs must not leave the results page afterwards, so
    // the stop revokes the navigation grants this round handed out.
    await revokeSearchGrants(runId);
    // Search has no page of its own left to close: stopSearches already dropped
    // the alarm and the short timer, and each search tab closes itself. The
    // dashboard record stays. finish() in the dashboard visit still holds this
    // tab's id and will call tabs.remove when its timer, its stop watch, or a
    // late message arrives. Deleting the record here would let a new round — or
    // a page the user opened afterwards — reuse that id and be closed instead.
    // The dashboard visit ends the daily and claim records when it closes.
    await endRun(runId, 'search');
    // Reading has no page either, and its only in-worker work was the step just
    // cleared. Its result is already settled above, so the flag can go now; a
    // step that was mid-flight is turned away by the same record check.
    await endRun(runId, 'read');
    // 签到没有页面，也没有报警：一次请求要么已经发出，要么还没发。
    await endRun(runId, 'checkin');
    // 更多活动的页面由它自己的收尾关闭（见 tabCleanup 的停止分支）。
    await endRun(runId, 'offers');
    return { accepted: true };
}

// Automatic entry point. Skipped entirely while auto-run is off, and each task
// that already has an attempt recorded for the local day is skipped inside
// runRewards. A manual press does not come through here.
export async function checkLastOpened(): Promise<void> {
    const s = await getStorageItems(['autoRunEnabled', 'autoRunDelay'], StorageValues.SYNC);
    if (!(s.autoRunEnabled ?? DEFAULTS.autoRunEnabled)) return;
    // 自动触发与第一次开标签之间留出的缓冲。冷启动时窗口、标签页和 content
    // script 都可能还没准备好，立即开标签会以"没有可用窗口"结束这一轮。0 表示
    // 不等待。等待期间 worker 被回收时这一轮什么都没做，下一次自动检查会重来。
    const delaySeconds = clampSetting('autoRunDelay', s.autoRunDelay);
    if (delaySeconds > 0) await new Promise<void>((resolve) => setTimeout(resolve, delaySeconds * 1000));
    await runRewards();
}

export function isDailyCheckAlarm(name: string): boolean {
    return name === DAILY_CHECK_ALARM;
}

// Armed only while auto-run is on AND at least one task is selected, so a
// fully disabled extension is not woken every few hours for nothing — the same
// discipline tabCleanup uses for its sweep alarm. The task toggles alone no
// longer arm it: they describe a manual round, not an automatic one.
export async function scheduleDailyCheckAlarm(): Promise<void> {
    const s = await getStorageItems(['autoRunEnabled', 'active', 'autoDaily', 'claimPoints', 'autoRead', 'autoCheckin', 'autoOffers'], StorageValues.SYNC);
    const autoRun = s.autoRunEnabled ?? DEFAULTS.autoRunEnabled;
    const hasTask =
        (s.active ?? DEFAULTS.active) ||
        (s.autoDaily ?? DEFAULTS.autoDaily) ||
        (s.claimPoints ?? DEFAULTS.claimPoints) ||
        (s.autoRead ?? DEFAULTS.autoRead) ||
        (s.autoCheckin ?? DEFAULTS.autoCheckin) ||
        (s.autoOffers ?? DEFAULTS.autoOffers);
    if (!autoRun || !hasTask) {
        await browser.alarms.clear(DAILY_CHECK_ALARM);
        await noteDailyCheckScheduled();
        return;
    }
    // Creating an alarm replaces it, which restarts the six-hour period. A worker
    // that woke an hour into that period must leave the schedule it already has.
    if (await browser.alarms.get(DAILY_CHECK_ALARM)) {
        await noteDailyCheckScheduled();
        return;
    }
    await browser.alarms.create(DAILY_CHECK_ALARM, { periodInMinutes: DAILY_CHECK_PERIOD_MINUTES });
    await noteDailyCheckScheduled();
}

export async function handleDailyCheckAlarm(alarm: { name: string }): Promise<void> {
    if (alarm.name !== DAILY_CHECK_ALARM) return;
    await checkLastOpened();
}

// Re-arms (or disarms) the alarm the moment a relevant toggle changes, so
// turning auto-run or the last task on/off takes effect immediately rather
// than waiting for the next restart — including a toggle synced in from
// another device. Turning auto-run off does not stop a round already running.
export function watchDailyFeatureToggles(): void {
    const reschedule = () => void scheduleDailyCheckAlarm();
    storage.watch<boolean>('sync:autoRunEnabled', reschedule);
    storage.watch<boolean>('sync:active', reschedule);
    storage.watch<boolean>('sync:autoDaily', reschedule);
    storage.watch<boolean>('sync:claimPoints', reschedule);
    storage.watch<boolean>('sync:autoRead', reschedule);
}

const SCHEDULE_STAMP_KEY = 'dailyCheckScheduledAt';

// Written after the alarm create or clear above has settled. The popup reads the
// alarm when this changes, so it does not sample the old schedule in the gap
// between the setting write and the background finishing the reschedule.
function noteDailyCheckScheduled(): Promise<void> {
    return setStorageItems({ [SCHEDULE_STAMP_KEY]: Date.now() }, StorageValues.LOCAL);
}

export async function handleInstallOrUpdate(details: { reason: string }): Promise<void> {
    if (details.reason === 'install') {
        await setStorageItems({
            active: DEFAULTS.active,
            autoDaily: DEFAULTS.autoDaily,
            accountLevel: DEFAULTS.accountLevel,
            timeout: DEFAULTS.timeout,
            searches: DEFAULTS.searches,
            closeTime: DEFAULTS.closeTime,
            openFirstResult: DEFAULTS.openFirstResult,
            claimPoints: DEFAULTS.claimPoints,
            autoRunEnabled: DEFAULTS.autoRunEnabled,
            autoRunDelay: DEFAULTS.autoRunDelay,
            autoRead: DEFAULTS.autoRead,
            readDelay: DEFAULTS.readDelay,
        }, StorageValues.SYNC);
        await setStorageItems({ [MIGRATION_KEY]: STATE_MIGRATION_VERSION }, StorageValues.LOCAL);
    } else if (details.reason === 'update') {
        await migrateRunState();
        setBadgeText('新');
    }
}

export async function handleStartup(): Promise<void> {
    await migrateRunState();
    // The worker's own start is the boundary between sessions: a run that
    // began before it belongs to the closed session, one that began after it
    // (for instance the daily alarm winning the race at launch) is this
    // session's and must not be killed by the cleanup below.
    const origin = typeof performance !== 'undefined' ? performance.timeOrigin : Number.NaN;
    const sessionStartedAt = Number.isFinite(origin) && origin > 0 ? Math.floor(origin) : WORKER_STARTED_AT;
    const existing = await currentRun();
    const staleRun = existing != null && runStartedAt(existing) < sessionStartedAt;
    if (staleRun && existing) {
        // Hold new rounds out while the old one is closed, otherwise a start
        // that slips in after the old record ends could lose the alarms this
        // cleanup is about to clear.
        beginStartupCleanup();
        try {
            // A search run never survives a browser restart. Alarms outlive the
            // session and would resume opening Bing tabs on their own, and the
            // local run record outlives it too: leaving that record as
            // `running` would make today's automatic start join a round whose
            // tabs are gone.
            await stopSearches();
            // Reading has no tab to close, only alarms and a short timer; a
            // restart invalidates both, and its progress record is settled by
            // abandonRun.
            await stopReading();
            await abandonRun('浏览器已重启，未能确认结果', { runId: existing.id, sessionStartedAt });
        } finally {
            endStartupCleanup();
        }
    }
    // Tab ids do not survive a restart. Drop only the registrations that
    // predate this session, so a round the daily alarm already started keeps
    // its own tabs tracked.
    await clearTrackedTabsBefore(sessionStartedAt);
    // Same idea for navigation grants: keep only those this session's round
    // issued, so a reused tab id cannot inherit an old permission.
    await clearSearchGrantsBefore(sessionStartedAt);
    const s = await getStorageItems(['autoRunEnabled'], StorageValues.SYNC);
    if (s.autoRunEnabled ?? DEFAULTS.autoRunEnabled) await checkLastOpened();
    await scheduleDailyCheckAlarm();
}
