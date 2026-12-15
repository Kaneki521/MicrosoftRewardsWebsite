import './App.css';
import { useEffect, useState } from 'react';
import { browser } from 'wxt/browser';
import { useStorage, type LoadState, type SaveState } from '@/entrypoints/hooks/useStorage';
import { useSearchProgress } from '@/entrypoints/hooks/useSearchProgress';
import { StorageValues } from '@/entrypoints/enums/storageValues';
import { DEFAULTS, HOUR_SETTING_LIMITS, SETTING_LIMITS, clampHourSetting, clampSetting } from '@/entrypoints/utils/settings';
import { clearBadge } from '@/entrypoints/utils/browserAction';
import { RECOMMENDED_MIN_TIMEOUT_SECONDS } from '@/entrypoints/utils/search';
import { ATTEMPTS_KEY, CONFIG_KEY, type RunConfig, type TaskAttempts, type TaskKind, type TaskResults } from '@/entrypoints/utils/runState';
import { localDateId } from '@/entrypoints/utils/localDate';
import NumberInput from '@/entrypoints/components/NumberInput';
import SearchPresetSelect from '@/entrypoints/components/SearchPresetSelect';
import ManualClaimButton from '@/entrypoints/components/ManualClaimButton';
import SearchProgressBar from '@/entrypoints/components/SearchProgressBar';
import TaskResultsList from '@/entrypoints/components/TaskResults';
import DiagnosticsPanel from '@/entrypoints/components/DiagnosticsPanel';
import DailyPointsSummary from '@/entrypoints/components/DailyPointsSummary';
import ReadAuthPanel from '@/entrypoints/components/ReadAuthPanel';
import Icon from '@/entrypoints/components/Icon';
import { useReadAuth } from '@/entrypoints/hooks/useReadAuth';
import { useReadProgress } from '@/entrypoints/hooks/useReadProgress';
import { useDailyPoints } from '@/entrypoints/hooks/useDailyPoints';
import { combinedLoad, combinedSave, countNeedsHandling, nextRoundSummary, resultsOfRound, statusView } from './status';

// The fork's own Chinese README, not the upstream one: the behaviour documented
// there (stopping a round, the auto-run switch, 已发起 versus 到账) is this fork's.
const HELP_URL = 'https://github.com/shixiaogaoya/MicrosoftRewardsWebsite#readme';
const REWARDS_URL = 'https://rewards.bing.com/';

// A running task is still in progress, not something the user has to confirm.
const ATTEMPT_LABELS: Record<TaskKind, string> = {
    search: '搜索',
    daily: '每日活动',
    claim: '领取积分',
    read: '阅读任务',
    checkin: '每日签到',
    offers: '更多活动',
};

function App() {
    const activeStore = useStorage<boolean>('active', DEFAULTS.active, StorageValues.SYNC);
    const autoDailyStore = useStorage<boolean>('autoDaily', DEFAULTS.autoDaily, StorageValues.SYNC);
    const searchesStore = useStorage<number>('searches', DEFAULTS.searches, StorageValues.SYNC);
    const timeoutStore = useStorage<number>('timeout', DEFAULTS.timeout, StorageValues.SYNC);
    const closeTimeStore = useStorage<number>('closeTime', DEFAULTS.closeTime, StorageValues.SYNC);
    const openFirstStore = useStorage<boolean>('openFirstResult', DEFAULTS.openFirstResult, StorageValues.SYNC);
    const claimStore = useStorage<boolean>('claimPoints', DEFAULTS.claimPoints, StorageValues.SYNC);
    const autoReadStore = useStorage<boolean>('autoRead', DEFAULTS.autoRead, StorageValues.SYNC);
    const autoCheckinStore = useStorage<boolean>('autoCheckin', DEFAULTS.autoCheckin, StorageValues.SYNC);
    const autoOffersStore = useStorage<boolean>('autoOffers', DEFAULTS.autoOffers, StorageValues.SYNC);
    const offerLingerStore = useStorage<number>('offerLinger', DEFAULTS.offerLinger, StorageValues.SYNC);
    const readDelayStore = useStorage<number>('readDelay', DEFAULTS.readDelay, StorageValues.SYNC);
    const autoRunStore = useStorage<boolean>('autoRunEnabled', DEFAULTS.autoRunEnabled, StorageValues.SYNC);
    const autoRunDelayStore = useStorage<number>('autoRunDelay', DEFAULTS.autoRunDelay, StorageValues.SYNC);
    const autoStartHourStore = useStorage<number>('autoStartHour', DEFAULTS.autoStartHour, StorageValues.SYNC);
    const autoIntervalHoursStore = useStorage<number>('autoIntervalHours', DEFAULTS.autoIntervalHours, StorageValues.SYNC);
    const active = activeStore.value;
    const setActive = activeStore.setValue;
    const autoDaily = autoDailyStore.value;
    const setAutoDaily = autoDailyStore.setValue;
    const searchesStored = searchesStore.value;
    const setSearches = searchesStore.setValue;
    const timeoutStored = timeoutStore.value;
    const setTimeoutValue = timeoutStore.setValue;
    const closeTimeStored = closeTimeStore.value;
    const setCloseTime = closeTimeStore.setValue;
    const openFirstResult = openFirstStore.value;
    const setOpenFirstResult = openFirstStore.setValue;
    const claimPoints = claimStore.value;
    const setClaimPoints = claimStore.setValue;
    const autoRead = autoReadStore.value;
    const autoCheckin = autoCheckinStore.value;
    const setAutoCheckin = autoCheckinStore.setValue;
    const autoOffers = autoOffersStore.value;
    const setAutoOffers = autoOffersStore.setValue;
    const offerLingerStored = offerLingerStore.value;
    const setOfferLinger = offerLingerStore.setValue;
    const setAutoRead = autoReadStore.setValue;
    const readDelayStored = readDelayStore.value;
    const setReadDelay = readDelayStore.setValue;
    const autoRunEnabled = autoRunStore.value;
    const setAutoRunEnabled = autoRunStore.setValue;
    const autoRunDelayStored = autoRunDelayStore.value;
    const setAutoRunDelay = autoRunDelayStore.setValue;
    const autoStartHourStored = autoStartHourStore.value;
    const setAutoStartHour = autoStartHourStore.setValue;
    const autoIntervalHoursStored = autoIntervalHoursStore.value;
    const setAutoIntervalHours = autoIntervalHoursStore.setValue;
    const [stopRequested, setStopRequested] = useState(false);
    // The settings live on their own view: the popup is one document, so this is
    // a view switch rather than a route. The diagnostics view sits behind the
    // settings, keeping the ordinary interface free of technical fields.
    const [showSettings, setShowSettings] = useState(false);
    const [showDiagnostics, setShowDiagnostics] = useState(false);
    const [attempts, setAttempts] = useState<TaskAttempts>({});
    const [nextCheck, setNextCheck] = useState<number | null>(null);
    const [frozenConfig, setFrozenConfig] = useState<RunConfig | null>(null);
    const { isLoaded, isSearching, completed, total, isRunning, phase, runId, results } = useSearchProgress();
    const readAuth = useReadAuth();
    const readProgress = useReadProgress();
    const dailyPoints = useDailyPoints();

    const searches = clampSetting('searches', searchesStored);
    const timeout = clampSetting('timeout', timeoutStored);
    const closeTime = clampSetting('closeTime', closeTimeStored);
    const readDelay = clampSetting('readDelay', readDelayStored);
    const offerLinger = clampSetting('offerLinger', offerLingerStored);
    const autoRunDelay = clampSetting('autoRunDelay', autoRunDelayStored);
    const autoStartHour = clampHourSetting('autoStartHour', autoStartHourStored);
    const autoIntervalHours = clampHourSetting('autoIntervalHours', autoIntervalHoursStored);

    // The update badge is dismissed once the popup is opened — but the badge
    // doubles as the live search counter, so a running count is left alone.
    useEffect(() => {
        if (isLoaded && !isSearching) clearBadge();
    }, [isLoaded, isSearching]);

    // The background drops the run record when cleanup finishes. Until then the
    // button stays on "正在停止" and cannot be pressed again.
    useEffect(() => {
        if (!isRunning) setStopRequested(false);
    }, [isRunning]);

    // Today's attempt dates and the existing daily-check alarm. Read only: the
    // background already owns both, and this view must not arm another timer.
    useEffect(() => {
        let cancelled = false;
        function refresh(): void {
            void browser.storage.local.get(ATTEMPTS_KEY).then((stored) => {
                if (cancelled) return;
                const value = stored[ATTEMPTS_KEY];
                setAttempts(value && typeof value === 'object' ? value as TaskAttempts : {});
            });
            void browser.alarms.get('dailyCheck').then((alarm) => {
                if (cancelled) return;
                setNextCheck(alarm?.scheduledTime ?? null);
            });
        }
        refresh();
        const onChanged: Parameters<typeof browser.storage.onChanged.addListener>[0] = (changes, area) => {
            if (area === 'local' && ATTEMPTS_KEY in changes) refresh();
        };
        const onAlarm: Parameters<typeof browser.alarms.onAlarm.addListener>[0] = (alarm) => {
            if (alarm.name === 'dailyCheck') refresh();
        };
        const onSyncChanged: Parameters<typeof browser.storage.onChanged.addListener>[0] = (changes, area) => {
            // dailyCheckScheduledAt is written after the background finishes
            // creating or clearing the alarm. Reading on the setting change
            // itself would still see the previous schedule.
            if (area === 'local' && changes.dailyCheckScheduledAt) refresh();
        };
        browser.storage.onChanged.addListener(onChanged);
        browser.storage.onChanged.addListener(onSyncChanged);
        browser.alarms.onAlarm.addListener(onAlarm);
        return () => {
            cancelled = true;
            browser.storage.onChanged.removeListener(onChanged);
            browser.storage.onChanged.removeListener(onSyncChanged);
            browser.alarms.onAlarm.removeListener(onAlarm);
        };
    }, []);

    // The count and gap shown while a round is running come from the config that
    // round froze at start. Editing settings changes the next round only.
    useEffect(() => {
        let cancelled = false;
        function readFrozen(): void {
            if (!isRunning) {
                setFrozenConfig(null);
                return;
            }
            void browser.storage.local.get(CONFIG_KEY).then((stored) => {
                if (cancelled) return;
                const value = stored[CONFIG_KEY] as RunConfig | undefined;
                setFrozenConfig(value && typeof value.searches === 'number' ? value : null);
            });
        }
        readFrozen();
        const onChanged: Parameters<typeof browser.storage.onChanged.addListener>[0] = (changes, area) => {
            if (area === 'local' && CONFIG_KEY in changes) readFrozen();
        };
        browser.storage.onChanged.addListener(onChanged);
        return () => {
            cancelled = true;
            browser.storage.onChanged.removeListener(onChanged);
        };
    }, [isRunning]);

    // Nothing has run yet: 0/N would read as stalled, so progress stays hidden.
    const hasSearchToShow = isLoaded && (isSearching || completed > 0);
    const hasResults = isLoaded && (results.search || results.daily || results.claim);
    // "开始任务" needs at least one task selected. Auto-run is a separate switch:
    // off only means the alarm and startup will not start a round.
    const hasTaskSelected = active || autoDaily || claimPoints || autoRead || autoCheckin || autoOffers;
    const isStopping = phase === 'stopping' || stopRequested;

    // Gaps this short are honoured, but whether Microsoft credits them cannot
    // be verified from the extension — so the field warns rather than silently
    // overriding the choice.
    const isTimeoutRisky = timeout < RECOMMENDED_MIN_TIMEOUT_SECONDS;

    const status = statusView({ isLoaded, isStopping, isRunning, results });
    const handlingCount = countNeedsHandling(results);
    const bindings = [activeStore, autoDailyStore, searchesStore, timeoutStore, closeTimeStore, openFirstStore, claimStore, autoReadStore, autoCheckinStore, autoOffersStore, offerLingerStore, readDelayStore, autoRunStore, autoRunDelayStore, autoStartHourStore, autoIntervalHoursStore];
    const saveState = combinedSave(bindings.map((binding) => binding.saveState));
    const loadState = combinedLoad(bindings.map((binding) => binding.loadState));
    // Starting a round uses the values on screen, so it waits until every
    // setting has been read and its latest edit is stored: a value still being
    // read, or one whose write has not gone through, is not a value a round may
    // run on. Stopping is not gated here — it sends no values.
    const settingsNotReady = loadState !== 'loaded' || saveState === 'saving' || saveState === 'error';
    // A failed read leaves the defaults on screen, not the user's settings, and
    // the hook holds every write back until its read has landed — so an edit
    // made in that window would only change what is on screen and be silently
    // replaced once the retry succeeds. The controls stay disabled until the
    // "重新读取" beside them brings the real values in; nothing is editable to
    // lose.
    const settingsUnreadable = loadState === 'error';
    const settingsDirtyWhileRunning = isRunning && frozenConfig != null && (
        frozenConfig.searches !== searches
        || frozenConfig.timeout !== timeout
        || frozenConfig.closeTime !== closeTime
        || (frozenConfig.readDelay ?? DEFAULTS.readDelay) !== readDelay
    );
    const displaySearches = isRunning && frozenConfig ? frozenConfig.searches : searches;
    const displayTimeout = isRunning && frozenConfig ? frozenConfig.timeout : timeout;

    // Opened from the settings view; "返回" goes back there.
    if (showDiagnostics) {
        return (
            <main className="popup">
                <header className="settings-header">
                    <button type="button" className="back-button" onClick={() => setShowDiagnostics(false)} aria-label="返回">
                        <Icon name="arrow-left" size="medium" />
                    </button>
                    <h1 className="settings-heading">诊断信息</h1>
                </header>
                <DiagnosticsPanel results={results} />
            </main>
        );
    }

    if (showSettings) {
        return (
            <main className="popup">
                <header className="settings-header">
                    <button type="button" className="back-button" onClick={() => setShowSettings(false)} aria-label="返回">
                        <Icon name="arrow-left" size="medium" />
                    </button>
                    <h1 className="settings-heading">设置</h1>
                </header>

                <section className="card">
                    <div className="switch-row">
                        <label className="switch-label" htmlFor="autoRunEnabled">每日自动执行</label>
                        <input
                            className="switch"
                            type="checkbox"
                            role="switch"
                            id="autoRunEnabled"
                            checked={autoRunEnabled}
                            disabled={settingsUnreadable}
                            onChange={(e) => setAutoRunEnabled(e.target.checked)}
                        />
                    </div>
                    <AutoRunNote enabled={autoRunEnabled} attempts={attempts} nextCheck={nextCheck} />
                    <div className="divider" />
                    <div className="param-grid">
                        <NumberInput
                            id="autoStartHour"
                            kind="autoStartHour"
                            label="每日开始时间"
                            unit="点"
                            hint={`${HOUR_SETTING_LIMITS.autoStartHour.min}～${HOUR_SETTING_LIMITS.autoStartHour.max} 的整数`}
                            value={autoStartHour}
                            onChange={setAutoStartHour}
                            disabled={settingsUnreadable}
                        />
                        <NumberInput
                            id="autoIntervalHours"
                            kind="autoIntervalHours"
                            label="检查间隔"
                            unit="小时"
                            hint={`${HOUR_SETTING_LIMITS.autoIntervalHours.min}～${HOUR_SETTING_LIMITS.autoIntervalHours.max} 的整数`}
                            value={autoIntervalHours}
                            onChange={setAutoIntervalHours}
                            disabled={settingsUnreadable}
                        />
                    </div>
                    <p className="field-note">每天在「每日开始时间」之后才开始自动执行，这一天之前一律不跑；之后每隔「检查间隔」小时再检查一次，落在开始时间之前的那次自动跳过、顺延到次日开始时。开始时间填 <strong>0</strong> 表示不限时段（全天按间隔执行）。</p>
                    <div className="param-grid">
                        <NumberInput
                            id="autoRunDelay"
                            kind="autoRunDelay"
                            label="自动执行前等待"
                            unit="秒"
                            hint={`${SETTING_LIMITS.autoRunDelay.min}～${SETTING_LIMITS.autoRunDelay.max} 的整数`}
                            value={autoRunDelay}
                            onChange={setAutoRunDelay}
                            disabled={settingsUnreadable}
                        />
                    </div>
                    <p className="field-note">浏览器启动和定时检查会先等待这段时间再开标签，给刚启动的浏览器留出窗口与页面就绪的时间；0 表示立即开始。手动「开始任务」不受影响。</p>
                </section>

                <div className="group">
                    <h2 className="group-title">执行内容</h2>
                    <section className="card">
                        <div className="tile-grid">
                            <TaskTile id="autoCheckbox" label="执行搜索" checked={active} onChange={setActive} disabled={settingsUnreadable} />
                            <TaskTile id="autoDaily" label="完成每日活动" checked={autoDaily} onChange={setAutoDaily} disabled={settingsUnreadable} />
                            <TaskTile id="claimPoints" label="领取积分" checked={claimPoints} onChange={setClaimPoints} disabled={settingsUnreadable} />
                            <TaskTile id="autoRead" label="完成阅读任务" checked={autoRead} onChange={setAutoRead} disabled={settingsUnreadable} />
                        <TaskTile id="autoCheckin" label="每日签到" checked={autoCheckin} onChange={setAutoCheckin} disabled={settingsUnreadable} />
                            <TaskTile id="autoOffers" label="更多活动" checked={autoOffers} onChange={setAutoOffers} disabled={settingsUnreadable} />
                        </div>
                    </section>
                </div>

                <div className="group">
                    <h2 className="group-title">搜索参数</h2>
                    <section className="card">
                        <SearchPresetSelect searches={searches} onSelect={setSearches} disabled={settingsUnreadable} />
                        <div className="divider" />
                        <div className="param-grid">
                            <NumberInput
                                id="searches"
                                kind="searches"
                                label="搜索次数"
                                unit="次"
                                hint={`${SETTING_LIMITS.searches.min}～${SETTING_LIMITS.searches.max} 的整数`}
                                value={searches}
                                onChange={setSearches}
                                disabled={settingsUnreadable}
                            />
                            <NumberInput
                                id="timeout"
                                kind="timeout"
                                label="搜索间隔"
                                unit="秒"
                                hint={`${SETTING_LIMITS.timeout.min}～${SETTING_LIMITS.timeout.max} 的整数`}
                                value={timeout}
                                onChange={setTimeoutValue}
                                disabled={settingsUnreadable}
                            />
                            <NumberInput
                                id="closeTime"
                                kind="closeTime"
                                label="加载后停留"
                                unit="秒"
                                hint={`${SETTING_LIMITS.closeTime.min}～${SETTING_LIMITS.closeTime.max} 的整数`}
                                value={closeTime}
                                onChange={setCloseTime}
                                disabled={settingsUnreadable}
                            />
                        </div>
                        <p className="field-note">页面加载完成后，等待指定时间再关闭；0 表示加载后尽快关闭。</p>
                        {isTimeoutRisky && (
                            <p className="field-warning" role="status">
                                短于 {RECOMMENDED_MIN_TIMEOUT_SECONDS} 秒的间隔是否会被计分，扩展无法确认；浏览器也可能把间隔拉长。建议 {DEFAULTS.timeout} 秒或更长；填 0 时实际约 1 秒。
                            </p>
                        )}
                        <div className="divider" />
                        <div className="search-option">
                            <TaskTile id="openFirstResult" label="打开首个结果" checked={openFirstResult} onChange={setOpenFirstResult} disabled={settingsUnreadable} />
                            <p className="field-note">搜索的附属设置。开启后，每个搜索页会在停留片刻后跳转到首个结果所在的网站。</p>
                        </div>
                    </section>
                </div>

                <div className="group">
                    <h2 className="group-title">阅读任务</h2>
                    <section className="card">
                        <div className="param-grid">
                            <NumberInput
                                id="readDelay"
                                kind="readDelay"
                                label="搜索完成后等待"
                                unit="秒"
                                hint={`${SETTING_LIMITS.readDelay.min}～${SETTING_LIMITS.readDelay.max} 的整数`}
                                value={readDelay}
                                onChange={setReadDelay}
                                disabled={settingsUnreadable}
                            />
                        </div>
                        <p className="field-note">搜索任务结束后等待指定秒数再开始阅读任务；0 表示搜索结束后立即开始。没有勾选搜索任务时，阅读任务在轮次开始后直接执行。</p>
                        <div className="divider" />
                        <ReadAuthPanel />
                    </section>
                </div>

                <div className="group">
                    <h2 className="group-title">更多活动</h2>
                    <section className="card">
                        <div className="param-grid">
                            <NumberInput
                                id="offerLinger"
                                kind="offerLinger"
                                label="活动页停留"
                                unit="秒"
                                hint={`${SETTING_LIMITS.offerLinger.min}～${SETTING_LIMITS.offerLinger.max} 的整数`}
                                value={offerLinger}
                                onChange={setOfferLinger}
                                disabled={settingsUnreadable}
                            />
                        </div>
                        <p className="field-note">勾选「更多活动」后，扩展会打开 Rewards 的「积分赚取」页，依次点开还没完成的活动卡片，每个页面停留上面这个秒数后关闭。停留时间太短时卡片可能不会显示「已完成」，把秒数调大即可。</p>
                    </section>
                </div>
                {settingsDirtyWhileRunning && (
                    <p className="field-note" role="status">设置将用于下一轮任务。</p>
                )}
                <LoadNote state={loadState} onRetry={() => retryFailedLoads(bindings)} />
                <SaveNote state={saveState} onRetry={() => retryFailed(bindings)} />

                <a className="ghost-button" href={HELP_URL} target="_blank" rel="noopener noreferrer" id="settingsHelpLink">
                    使用说明
                    <Icon name="external-link" />
                </a>
                <button type="button" className="advanced-row" id="diagnosticsEntry" onClick={() => setShowDiagnostics(true)}>
                    <span className="advanced-text">
                        <span className="advanced-title">诊断信息</span>
                        <span className="advanced-sub">预览并导出反馈问题用的脱敏快照</span>
                    </span>
                    <Icon name="chevron-right" />
                </button>
            </main>
        );
    }

    return (
        <main className="popup">
            <header className="header">
                <h1 className="heading">Rewards 助手</h1>
                <a className="help-button" href={HELP_URL} target="_blank" rel="noopener noreferrer" aria-label="帮助" id="helpLink">
                    <Icon name="circle-help" size="medium" />
                </a>
            </header>

            <section className="card card--status" aria-labelledby="status-heading">
                <h2 id="status-heading" className="visually-hidden">运行状态</h2>
                <div className="status-head">
                    <span className={`status-pill status-pill--${status.tone}`} role="status">
                        {status.text}
                    </span>
                </div>
                <p className="round-note">
                    {isRunning
                        ? runningSummary(resultsOfRound(results, runId), displaySearches, displayTimeout)
                        : nextRoundSummary({ search: active, daily: autoDaily, claim: claimPoints, read: autoRead, checkin: autoCheckin, offers: autoOffers, searches, timeout })}
                </p>
                {settingsDirtyWhileRunning && (
                    <p className="field-note" role="status">设置将用于下一轮任务。</p>
                )}

                {hasSearchToShow && <SearchProgressBar completed={completed} total={total} />}
                {autoRead && !isRunning && readAuth.isLoaded && !readAuth.authorized && (
                    <p className="field-warning" role="status">阅读任务已开启但尚未授权，请在“高级设置”中完成授权。</p>
                )}

                <ManualClaimButton
                    isRunning={isRunning}
                    isStopping={isStopping}
                    canStart={hasTaskSelected}
                    disabled={!isLoaded || isStopping || settingsNotReady}
                    onStop={() => setStopRequested(true)}
                    // The stop was refused or never answered while the round may
                    // still be running: unroll the mark, or the button stays on
                    // "正在停止" and the stop cannot be sent again.
                    onStopFailed={() => setStopRequested(false)}
                />
                {!hasTaskSelected && !isRunning && (
                    <p className="field-warning" role="status">请在设置中选择至少一项任务</p>
                )}
            </section>

            {hasResults && (
                <section className="card" aria-labelledby="results-heading">
                    <div className="card-head">
                        <h2 id="results-heading" className="card-title">任务进度</h2>
                        {handlingCount > 0 && <span className="card-head-note">{handlingCount} 项需处理</span>}
                    </div>
                    <TaskResultsList
                        results={results}
                        isRunning={isRunning}
                        runId={runId}
                        settingsNotReady={settingsNotReady}
                        readProgress={readProgress}
                        readDelaySeconds={readDelay}
                        readWaitingForSearch={isRunning && results.search?.status === 'running'}
                    />
                    {/* 任务进度最下面一条：今天账号实际增加了多少分（用总分差值算）。 */}
                    <DailyPointsSummary points={dailyPoints} visible={!isRunning} />
                </section>
            )}

            <section className="card">
                <div className="switch-row">
                    <label className="switch-label" htmlFor="autoRunEnabled">每日自动执行</label>
                    <input
                        className="switch"
                        type="checkbox"
                        role="switch"
                        id="autoRunEnabled"
                        checked={autoRunEnabled}
                        disabled={settingsUnreadable}
                        onChange={(e) => setAutoRunEnabled(e.target.checked)}
                    />
                </div>
                <AutoRunNote enabled={autoRunEnabled} attempts={attempts} nextCheck={nextCheck} />
                <div className="divider" />
                <button type="button" className="advanced-row" onClick={() => setShowSettings(true)}>
                    <span className="advanced-text">
                        <span className="advanced-title">高级设置</span>
                        <span className="advanced-sub">{nextRoundSummary({ search: active, daily: autoDaily, claim: claimPoints, read: autoRead, checkin: autoCheckin, offers: autoOffers, searches, timeout })}</span>
                    </span>
                    <Icon name="chevron-right" />
                </button>
            </section>

            <LoadNote state={loadState} onRetry={() => retryFailedLoads(bindings)} />
            <SaveNote state={saveState} onRetry={() => retryFailed(bindings)} />
            <a className="ghost-button" href={REWARDS_URL} target="_blank" rel="noopener noreferrer" id="rewardsLink">
                打开 Rewards
                <Icon name="external-link" />
            </a>
        </main>
    );
}

// What this round is actually doing, from the results it recorded at start.
// The search count is the frozen one, so a later edit of the setting cannot
// change the line while the round is still going.
function runningSummary(results: TaskResults, searches: number, timeout: number): string {
    const parts = [
        results.search && `搜索 ${searches} 次 · 间隔 ${timeout} 秒`,
        results.daily && '每日活动',
        results.claim && '领取积分',
    ].filter(Boolean);
    return parts.length > 0 ? `本轮 ${parts.join(' · ')}` : '本轮任务进行中';
}

function retryFailed(bindings: { saveState: SaveState; retrySave: () => void }[]): void {
    for (const binding of bindings) {
        if (binding.saveState === 'error') binding.retrySave();
    }
}

function retryFailedLoads(bindings: { loadState: LoadState; retryLoad: () => void }[]): void {
    for (const binding of bindings) {
        if (binding.loadState === 'error') binding.retryLoad();
    }
}

// A failed read leaves the defaults on screen, so the failure carries its own
// retry — on both views, next to the save note.
function LoadNote({ state, onRetry }: { state: LoadState; onRetry: () => void }) {
    if (state !== 'error') return null;
    return (
        <p className="save-note save-note--error" role="status">
            设置读取失败
            <button type="button" className="save-retry" onClick={onRetry}>重新读取</button>
        </p>
    );
}

function SaveNote({ state, onRetry }: { state: SaveState; onRetry: () => void }) {
    if (state === 'idle') return null;
    const failed = state === 'error';
    return (
        <p className={`save-note${failed ? ' save-note--error' : ''}`} role="status">
            {state === 'saving' ? '正在保存' : failed ? '保存失败，请重试' : '已保存'}
            {failed && (
                <button type="button" className="save-retry" onClick={onRetry}>重试保存</button>
            )}
        </p>
    );
}

const CHECK_TIME = new Intl.DateTimeFormat('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
});

function AutoRunNote({ enabled, attempts, nextCheck }: {
    enabled: boolean;
    attempts: TaskAttempts;
    nextCheck: number | null;
}) {
    if (!enabled) return <p className="field-note">每日自动未开启</p>;
    const today = localDateId();
    const tried = (Object.keys(ATTEMPT_LABELS) as TaskKind[])
        .filter((kind) => attempts[kind] === today)
        .map((kind) => ATTEMPT_LABELS[kind]);
    return (
        <div className="auto-note">
            <p className="field-note">浏览器启动时检查，之后约每 6 小时检查</p>
            <p className="field-note">每日活动与领取会在前台打开 Rewards 页面执行，运行期间会临时切换标签页；结束后回到原来的标签页，若你在运行中切换了页面则保持当前页面不动。</p>
            {tried.length > 0 && (
                <p className="field-note">今日已尝试：{tried.join('、')}。已尝试不等于已完成；无论结果如何，当日自动检查不会再试，可用「开始任务」或对应任务的重试按钮手动执行。</p>
            )}
            {nextCheck != null && <p className="field-note">下次检查：{CHECK_TIME.format(nextCheck)}</p>}
        </div>
    );
}

interface TaskTileProps {
    id: string;
    label: string;
    checked: boolean;
    onChange: (checked: boolean) => void;
    // While the stored value could not be read, the shown state is the default,
    // not the user's setting — a flip made then would never reach storage.
    disabled?: boolean;
}

function TaskTile({ id, label, checked, onChange, disabled }: TaskTileProps) {
    return (
        <label className={`tile${checked ? ' tile--on' : ''}`} htmlFor={id}>
            <input
                className="tile-input"
                type="checkbox"
                id={id}
                checked={checked}
                disabled={disabled}
                onChange={(e) => onChange(e.target.checked)}
            />
            <span className="tile-box" aria-hidden="true">
                <Icon name="check" />
            </span>
            {label}
        </label>
    );
}

export default App;
