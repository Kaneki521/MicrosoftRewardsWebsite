import { storage } from '#imports';
import { browser } from 'wxt/browser';
import { getStorageItems, setStorageItems } from '@/entrypoints/hooks/useStorage';
import { StorageValues } from '@/entrypoints/enums/storageValues';
import { DEFAULTS, clampHourSetting, clampSetting } from '@/entrypoints/utils/settings';
import { localDateId } from '@/entrypoints/utils/localDate';
import { setBadgeText } from '@/entrypoints/utils/browserAction';
import { MIGRATION_KEY, STATE_MIGRATION_VERSION, TASK_KINDS, runStartedAt, type CommandReceipt, type RunConfig, type TaskKind, type TaskResult } from '@/entrypoints/utils/runState';
import { openDailyRewards } from './dailyRewards';
import { finishSearch, startSearches, stopSearches } from './searchRunner';
import { finishRead, scheduleReadingStart, startReading, stopReading } from './readRunner';
import { finishCheckin, startCheckin } from './checkinRunner';
import { finishOffers, openOffers } from './offersRunner';
import { logEvent } from '@/entrypoints/utils/debugLog';
import { resumeStaleRound } from './resumeRunner';
import { clearTrackedTabsBefore } from './tabCleanup';
import { abandonRun, beginRun, beginStartupCleanup, claimNextStage, clearSearchGrantsBefore, currentRun, endRun, endStartupCleanup, noteAttempt, readAttempts, readConfig, recordResult, requestStop, revokeAttempt, revokeSearchGrants, setRoundProgressHandler, settleUnresolved } from './taskRun';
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
// 早晨补跑附加的随机抖动上限（分钟），避免每天同一秒打点。
const MORNING_JITTER_MAX_MINUTES = 30;
// 天亮补跑用独立报警名：同名 create 会替换周期报警，把 6 小时节奏弄乱。
const MORNING_CHECK_ALARM = 'dailyCheckMorning';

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
// once the round has started, or the reason it was refused. Tasks run one stage
// at a time in the order held by the durable queue; the dashboard stage groups
// daily cards and claim into one tab visit.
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
    const run = await beginRun(pending, plan.config, {
        // 单项签到重试是用户明确要求再签一次，忽略「今天已签」。这个意图要能让
        // 后续阶段推进时仍看到，所以记进轮次状态，而不是只留在本次调用栈里。
        forceCheckin: options.manual === true && options.only?.length === 1 && options.only[0] === 'checkin',
    });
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

    // 第一阶段在这里启动；之后每个任务收尾时由 endRun 触发 advanceRound，
    // 同一时刻只会有一个阶段在跑。
    await advanceRound(run.id, windowId);
    return { accepted: true };
}

async function launchStage(
    runId: number,
    stage: TaskKind[],
    config: RunConfig,
    windowId?: number
): Promise<void> {
    await logEvent('round', 'round.stage.start', { runId, d: { kinds: stage.join('+') } });
    if (stage.includes('checkin')) {
        const run = await currentRun();
        void startCheckin(runId, { force: run?.id === runId && run.forceCheckin === true }).catch((error: unknown) =>
            finishCheckin(runId, { status: 'failed', reason: reasonOf(error) })
        );
        return;
    }
    if (stage.includes('offers')) {
        void openOffers(runId, config.offerLinger ?? DEFAULTS.offerLinger, windowId).catch((error: unknown) =>
            finishOffers(runId, { status: 'failed', reason: reasonOf(error) })
        );
        return;
    }
    if (stage.includes('daily') || stage.includes('claim')) {
        void openDailyRewards(runId, {
            doDailySet: stage.includes('daily'),
            doClaim: stage.includes('claim'),
        }, windowId).catch((error: unknown) => failDashboard(runId, stage, error));
        return;
    }
    if (stage.includes('search')) {
        void startSearches(runId, config, windowId).catch((error: unknown) =>
            finishSearch(runId, { status: 'failed', reason: reasonOf(error) })
        );
        return;
    }
    if (stage.includes('read')) {
        const run = await currentRun();
        const hadSearch = run?.plannedKinds?.includes('search') === true;
        if (hadSearch) {
            const delaySeconds = clampSetting('readDelay', config.readDelay ?? DEFAULTS.readDelay);
            void scheduleReadingStart(runId, delaySeconds * 1000).catch((error: unknown) =>
                finishRead(runId, { status: 'failed', reason: reasonOf(error) })
            );
        } else {
            void startReading(runId).catch((error: unknown) =>
                finishRead(runId, { status: 'failed', reason: reasonOf(error) })
            );
        }
    }
}

// 从持久化队列取下一阶段并启动。可由任务收尾、一轮开始或重启续跑调用；
// claimNextStage 保证同一阶段只被一个调用取走。
export async function advanceRound(runId: number, windowId?: number): Promise<void> {
    const stage = await claimNextStage(runId);
    if (!stage) return;
    const config = await readConfig();
    if (!config) {
        for (const kind of stage) {
            await recordResult(runId, kind, { status: 'failed', reason: '本轮的配置丢失' });
            await endRun(runId, kind);
        }
        return;
    }
    let targetWindow = windowId;
    if (targetWindow == null) {
        const probe = await probeNormalWindow();
        targetWindow = probe.known ? probe.windowId : undefined;
    }
    await launchStage(runId, stage, config, targetWindow);
}

// endRun 负责在每项收尾后调用它。注册放在模块加载时，避免 taskRun 反向导入
// 这个模块造成循环依赖。
setRoundProgressHandler((runId) => {
    void advanceRound(runId).catch(() => {});
});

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
    const s = await getStorageItems(['autoRunEnabled', 'autoRunDelay', 'autoStartHour'], StorageValues.SYNC);
    if (!(s.autoRunEnabled ?? DEFAULTS.autoRunEnabled)) return;
    // 开始时刻之前不自动执行（默认 0–7 点）。闸门放在这个入口里而不是只拦报警：
    // 浏览器启动、设置变更都从同一个入口进来，只拦报警会漏掉「凌晨开机」。
    const startHour = clampHourSetting('autoStartHour', s.autoStartHour);
    if (inQuietWindow(Date.now(), startHour)) {
        await armMorningCheck();
        return;
    }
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

export function isMorningCheckAlarm(name: string): boolean {
    return name === MORNING_CHECK_ALARM;
}

// 开始在 startHour 之前就不自动执行：这段时间用户多半在睡，跑一轮没有意义，也
// 容易在半路被浏览器回收。startHour 为 0 时窗口为空，等于不限时段。
export function inQuietWindow(now: number, startHour: number): boolean {
    const hour = new Date(now).getHours();
    return hour >= 0 && hour < startHour;
}

// 当天 startHour 之后（含随机抖动）的时刻；已经过了就退到一分钟后，避免排到过去。
function morningAt(now: number, startHour: number): number {
    const target = new Date(now);
    target.setHours(startHour, 0, 0, 0);
    const jitterMs = Math.floor(Math.random() * MORNING_JITTER_MAX_MINUTES * 60000);
    const when = target.getTime() + jitterMs;
    return when > now ? when : now + 60000;
}

// 报警建不起来也不能让主流程失败：周期报警本身仍按既有节奏触发。
async function alarmQuietly(call: () => unknown): Promise<void> {
    try {
        await call();
    } catch {
        // 忽略
    }
}

// 安排「天亮后补跑」。只在自动执行开着时排；关掉开关时由下面的 disarm 清掉。
async function armMorningCheck(): Promise<void> {
    const s = await getStorageItems(['autoRunEnabled', 'autoStartHour'], StorageValues.SYNC);
    if (!(s.autoRunEnabled ?? DEFAULTS.autoRunEnabled)) {
        await alarmQuietly(() => browser.alarms.clear(MORNING_CHECK_ALARM));
        return;
    }
    // 已经存在就保留原计划：重复 create 会把它推到更晚。
    if (await browser.alarms.get(MORNING_CHECK_ALARM)) return;
    const startHour = clampHourSetting('autoStartHour', s.autoStartHour);
    const when = morningAt(Date.now(), startHour);
    await alarmQuietly(() => browser.alarms.create(MORNING_CHECK_ALARM, { when }));
    await logEvent('alarm', 'alarm.morning.armed', {
        d: { at: new Date(when).toLocaleTimeString('zh-CN', { hour12: false }), startHour },
    });
}

// Armed only while auto-run is on AND at least one task is selected, so a
// fully disabled extension is not woken every few hours for nothing — the same
// discipline tabCleanup uses for its sweep alarm. The task toggles alone no
// longer arm it: they describe a manual round, not an automatic one.
export async function scheduleDailyCheckAlarm(): Promise<void> {
    const s = await getStorageItems(['autoRunEnabled', 'active', 'autoDaily', 'claimPoints', 'autoRead', 'autoCheckin', 'autoOffers', 'autoStartHour', 'autoIntervalHours'], StorageValues.SYNC);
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
        // 自动执行关掉（或一个任务都没选）时，天亮补跑也不能留着。
        await alarmQuietly(() => browser.alarms.clear(MORNING_CHECK_ALARM));
        await noteDailyCheckScheduled();
        return;
    }
    const startHour = clampHourSetting('autoStartHour', s.autoStartHour);
    const periodInMinutes = clampHourSetting('autoIntervalHours', s.autoIntervalHours) * 60;
    // 落在静默窗口里：排一条天亮后的补跑，周期报警本身维持原样。
    if (inQuietWindow(Date.now(), startHour)) await armMorningCheck();
    // Creating an alarm replaces it, which restarts the period. A worker that woke
    // an hour into that period must leave the schedule it already has.
    if (await browser.alarms.get(DAILY_CHECK_ALARM)) {
        await noteDailyCheckScheduled();
        return;
    }
    await browser.alarms.create(DAILY_CHECK_ALARM, { periodInMinutes });
    await noteDailyCheckScheduled();
}

export async function handleDailyCheckAlarm(alarm: { name: string }): Promise<void> {
    if (alarm.name !== DAILY_CHECK_ALARM) return;
    const s = await getStorageItems(['autoStartHour'], StorageValues.SYNC);
    const startHour = clampHourSetting('autoStartHour', s.autoStartHour);
    // 命中静默窗口：不执行，改排开始时刻之后的一次。
    if (inQuietWindow(Date.now(), startHour)) {
        await logEvent('alarm', 'alarm.daily.skipped-quiet', { d: { hour: new Date().getHours(), startHour } });
        await armMorningCheck();
        return;
    }
    await logEvent('alarm', 'alarm.daily.run', { d: { hour: new Date().getHours() } });
    await checkLastOpened();
}

// 天亮后的补跑。触发时再查一次开关与窗口：等待期间开关可能被关掉，系统时间
// 也可能被改过，不能沿用排下这条报警时的判断。
export async function handleMorningCheckAlarm(alarm: { name: string }): Promise<void> {
    if (alarm.name !== MORNING_CHECK_ALARM) return;
    await alarmQuietly(() => browser.alarms.clear(MORNING_CHECK_ALARM));
    const s = await getStorageItems(['autoRunEnabled', 'autoStartHour', 'autoIntervalHours'], StorageValues.SYNC);
    if (!(s.autoRunEnabled ?? DEFAULTS.autoRunEnabled)) {
        await logEvent('alarm', 'alarm.morning.disarmed', {});
        return;
    }
    const startHour = clampHourSetting('autoStartHour', s.autoStartHour);
    if (inQuietWindow(Date.now(), startHour)) {
        await armMorningCheck();
        return;
    }
    const periodInMinutes = clampHourSetting('autoIntervalHours', s.autoIntervalHours) * 60;
    await logEvent('alarm', 'alarm.morning.run', { d: { hour: new Date().getHours(), startHour, periodInMinutes } });
    // 先把周期对齐到「从现在开始」：今天第一轮在开始时刻，之后按间隔往后推，落进
    // 静默窗口的那次由 handleDailyCheckAlarm 跳过。对齐放在执行之前——本轮要跑
    // 多久、会不会半路被回收，都不该影响下一次检查的时刻。
    await alarmQuietly(() => browser.alarms.create(DAILY_CHECK_ALARM, { periodInMinutes }));
    await noteDailyCheckScheduled();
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
    // 开始时刻与间隔改了要立即重排：否则新的间隔要等旧报警触发一次才生效。
    storage.watch<number>('sync:autoStartHour', reschedule);
    storage.watch<number>('sync:autoIntervalHours', reschedule);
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
    // 上一轮是否还能接着做。重启不再把整轮判为中断然后重开：搜索与阅读从断点
    // 继续，一天只做一次的任务（每日活动等）按结果待确认收下、当天不重做。
    let resumed = false;
    if (staleRun && existing) {
        // Hold new rounds out while the old one is settled, otherwise a start
        // that slips in after the old record ends could lose the alarms this
        // cleanup is about to clear.
        beginStartupCleanup();
        try {
            resumed = await resumeStaleRound(existing);
        } catch {
            // 续跑本身出错时退回原来的收尾方式，别让记录一直挂着挡住后续启动。
            await abandonRun('浏览器已重启，未能确认结果', { runId: existing.id, sessionStartedAt }).catch(() => {});
            resumed = false;
        } finally {
            endStartupCleanup();
        }
        // 续跑期间 endRun 不会自动推进（启动清理窗口内禁止启动新任务）。
        // 这里补一次：若正在续跑的任务已经同步收尾，就启动队列里的下一阶段。
        if (resumed && existing) await advanceRound(existing.id).catch(() => {});
    }
    // Tab ids do not survive a restart. Drop only the registrations that
    // predate this session, so a round the daily alarm already started keeps
    // its own tabs tracked.
    await clearTrackedTabsBefore(sessionStartedAt);
    // Same idea for navigation grants: keep only those this session's round
    // issued, so a reused tab id cannot inherit an old permission.
    await clearSearchGrantsBefore(sessionStartedAt);
    const s = await getStorageItems(['autoRunEnabled'], StorageValues.SYNC);
    // 已经续跑的一轮不必再触发一轮新的自动检查：它此刻就在跑，而且今天已经做过
    // 的活动不该再被安排一次。
    if (!resumed && (s.autoRunEnabled ?? DEFAULTS.autoRunEnabled)) await checkLastOpened();
    await scheduleDailyCheckAlarm();
}
