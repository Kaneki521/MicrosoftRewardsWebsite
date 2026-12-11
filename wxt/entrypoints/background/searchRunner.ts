import { browser } from 'wxt/browser';
import { storage } from '#imports';
import { getRndInteger } from '@/entrypoints/utils/helpers';
import { FIRST_RESULT_NAV_WINDOW_MS } from '@/entrypoints/utils/firstResult';
import { buildSearchQuery, buildSearchUrl, nextDelayMs, shouldOpenMore } from '@/entrypoints/utils/search';
import { getStorageItem } from '@/entrypoints/hooks/useStorage';
import { StorageValues } from '@/entrypoints/enums/storageValues';
import { clearBadge, setSearchCountBadge } from '@/entrypoints/utils/browserAction';
import { DEFAULTS, clampSetting } from '@/entrypoints/utils/settings';
import type { RunConfig } from '@/entrypoints/utils/runState';
import { trackTab, untrackTab } from './tabCleanup';
import { NO_WINDOW_REASON, isWindowUnavailableError, resolveWindowId, withWindowId } from './tabWindow';
import { scheduleReadingStart } from './readRunner';
import { localDateId } from '@/entrypoints/utils/localDate';
import { claimStep, clearSearchGrants, currentRun, endRun, noteSearchDeadline, noteSearchTab, readConfig, readProgress, readSearchGrants, recordResult, revokeAttempt, revokeSearchGrants, writeProgress, writeProgressIfRunning, type TaskRunState } from './taskRun';

const ALARM_NAME = 'openTabAlarm';
// A search tab closes `closeTime` after it finishes loading, so the durable
// cleanup deadline has to allow for the load on top of that — a slow page must
// not be swept away before its search has had a chance to register.
const SEARCH_TAB_LOAD_ALLOWANCE_MS = 60000;

// Chrome silently clamps any alarm shorter than this to 30s, so a gap the user
// configured below it cannot be expressed as an alarm at all.
const ALARM_MIN_DELAY_MS = 30000;

// How long past its due time a search step may still be considered waiting.
// The alarm is the durable trigger, and a suspended worker is woken for it; a
// margin well past that separates a normal wake-up from an abandoned round.
const SEARCH_STEP_WAKE_ALLOWANCE_MS = 120000;

// The alarm is named for the round and the step it was armed for, not just the
// feature. An alarm outlives the round that created it: after a stop and a fresh
// start, the old one still fires, and a name alone would let it advance whatever
// round happens to be current. Carrying both values lets a firing be attributed
// to exactly one step of one round, and stale ones are dropped.
function searchAlarmName(runId: number, step: number): string {
    return `${ALARM_NAME}:${runId}:${step}`;
}

export function isSearchAlarm(name: string): boolean {
    return name === ALARM_NAME || name.startsWith(`${ALARM_NAME}:`);
}

function parseSearchAlarm(name: string): { runId: number; step: number } | null {
    const match = /^openTabAlarm:(\d+):(\d+)$/.exec(name);
    if (!match) return null;
    return { runId: Number(match[1]), step: Number(match[2]) };
}

// Opens tab #1 immediately, then schedules the rest. The count, the gap and the
// close time are the ones frozen into this round, not whatever the settings say
// now — editing them mid-run applies to the next round.
export async function startSearches(runId: number, config: RunConfig, windowId?: number): Promise<void> {
    await runSearchStep(runId, 1, config, windowId);
}

// 浏览器重启后的续跑：从已经完成的次数往后接着开，不从头开始。
// 重启前记下的搜索进度（opened）是本轮真实的成果，重跑一遍只会多开无用的标签。
export async function resumeSearches(runId: number, config: RunConfig, windowId?: number): Promise<void> {
    const progress = await readProgress();
    const opened = progress?.opened ?? 0;
    if (!shouldOpenMore(opened, config.searches)) {
        await finishSearch(runId, { status: 'completed' });
        return;
    }
    await runSearchStep(runId, opened + 1, config, windowId);
}

export async function handleAlarmStep(alarm: { name: string }): Promise<void> {
    if (!isSearchAlarm(alarm.name)) return;
    const target = parseSearchAlarm(alarm.name);
    // A bare alarm name carries no round, so there is no step it could safely
    // advance: the round it belonged to cannot be identified. Ignoring it is
    // right — the next step is armed by name once its own round runs.
    if (!target) return;
    const run = await currentRun();
    // The alarm names the round and step it was armed for. A firing whose round
    // has ended, or whose step is no longer the next one, is a leftover from a
    // stopped or replaced run: it must not touch whatever round is current now.
    if (!run || run.id !== target.runId || run.phase !== 'running' || !run.search) return;
    const config = await readConfig();
    if (!config) {
        await finishSearch(run.id, { status: 'failed', reason: '本轮搜索配置丢失' });
        return;
    }
    const progress = await readProgress();
    const opened = progress?.opened ?? 0;
    // Only the step this alarm was armed for may run. Anything else is a stale
    // firing (an old alarm, or one already consumed by the other trigger).
    if (target.step !== opened + 1) return;
    const searchesStillOn = await getStorageItem<boolean>('active', StorageValues.SYNC);

    // Alarms outlive the setting that created them (they survive a browser
    // restart), so re-check the toggle every step: with "执行搜索" off, a leftover
    // alarm must not keep opening Bing tabs. The frozen count is what decides
    // "are we done", not the live setting.
    if (searchesStillOn === false || !shouldOpenMore(opened, config.searches)) {
        await finishSearch(run.id, searchesStillOn === false
            ? { status: 'cancelled', reason: '已关闭搜索' }
            : { status: 'completed' });
        return;
    }
    await runSearchStep(run.id, target.step, config);
}

// Claims this step before doing anything it cannot undo. The in-worker timer and
// the 30s backstop alarm both arrive here; whichever lands second sees the step
// already taken and returns. A callback whose round was stopped or replaced fails
// the same check, so it cannot open a tab or rewrite the new round's count.
//
// A step that fails outright — the tab open, a storage write, arming the next
// alarm — is settled on its own round through the same end step as every other
// ending. Letting the rejection escape to the alarm caller left the result
// `running` and the record blocking every later start.
async function runSearchStep(runId: number, step: number, config: RunConfig, windowId?: number): Promise<void> {
    if (!(await claimStep(runId, step, 'search'))) return;
    try {
        await openSearchTab(runId, config.closeTime * 1000, windowId);
        // Stop can land while the tab is being created. The tab itself cannot be
        // uncreated, but it is already registered for cleanup; this step must not
        // put the round back into "running" or arm another one.
        if (!(await stillRunning(runId))) {
            clearBadge();
            return;
        }
        // A failed write means the round ended between the check above and the
        // queued write, so this step is no longer current: no further scheduling.
        if (!(await recordProgress(runId, step, config.searches))) {
            clearBadge();
            return;
        }
        if (shouldOpenMore(step, config.searches)) {
            await scheduleNextStep(runId, step + 1, config.timeout);
        } else {
            await finishSearch(runId, { status: 'completed' });
        }
    } catch (error) {
        // 浏览器刚启动、还没有窗口时 create 会失败，这不是搜索本身的失败：只在
        // 这一轮的第一次开标签时撤回"今日已尝试"，让当天后续的自动检查还能重跑。
        // 已经开出搜索的轮次照旧保留尝试，那是我跑过一部分的真实记录。
        if (step === 1 && isWindowUnavailableError(error)) {
            await revokeAttempt(runId, 'search', localDateId()).catch(() => {});
        }
        await finishSearch(runId, {
            status: 'failed',
            reason: isWindowUnavailableError(error) ? NO_WINDOW_REASON : reasonOf(error),
        });
    }
}

async function stillRunning(runId: number): Promise<boolean> {
    const run = await getStorageItem<TaskRunState>('taskRun', StorageValues.LOCAL);
    return run?.id === runId && run.phase === 'running' && run.search;
}

// Waits out the gap before the next search, then runs the step.
//
// A gap of 30s or more is left to the alarm: durable, and the only thing that
// survives the service worker being torn down. A shorter gap also needs an
// in-worker timer, because Chrome rounds a sub-30s alarm up to 30s — which used
// to make every setting under 20s behave as 30s. The timer does not outlive a
// teardown, so the alarm is still armed at that 30s minimum as a backstop: worst
// case the run resumes ~30s late instead of stalling for good.
//
// Whichever path fires first re-schedules under the same alarm name, and
// creating an alarm replaces the pending one, so a step never runs twice.
let shortStepTimer: ReturnType<typeof setTimeout> | undefined;

async function scheduleNextStep(runId: number, step: number, searchTimeout: number): Promise<void> {
    const delayMs = nextDelayMs(searchTimeout);
    const name = searchAlarmName(runId, step);
    // Both writes below are awaited. The alarm is the durable trigger for the
    // next step and the deadline is what the sweep judges the round by, so a
    // create or a note that never settled must fail this step — which ends the
    // round — instead of leaving a deadline recorded for a wake-up that was
    // never armed.
    await browser.alarms.create(name, { delayInMinutes: Math.max(delayMs, ALARM_MIN_DELAY_MS) / 60000 });
    // Search has no page the sweep can judge it by, even when the dashboard is
    // still open. Recording when the next step is due lets a sweep after a
    // worker restart tell "waiting" from "abandoned", instead of leaving the
    // record to block every later start.
    await noteSearchDeadline(runId, Date.now() + Math.max(delayMs, ALARM_MIN_DELAY_MS) + SEARCH_STEP_WAKE_ALLOWANCE_MS);
    clearShortStepTimer();
    if (delayMs < ALARM_MIN_DELAY_MS) {
        shortStepTimer = setTimeout(() => {
            shortStepTimer = undefined;
            void handleAlarmStep({ name });
        }, delayMs);
    }
}

function clearShortStepTimer(): void {
    if (shortStepTimer !== undefined) {
        clearTimeout(shortStepTimer);
        shortStepTimer = undefined;
    }
}

export async function stopSearches(): Promise<void> {
    const progress = await readProgress();
    if (progress?.isSearching) await writeProgress({ ...progress, isSearching: false });
    clearBadge();
    clearShortStepTimer();
    // Only this feature's alarms: clearAll() also wiped the tab-cleanup sweep,
    // which left every tab the run had opened on screen for good. Every search
    // alarm is ours, including one left by a round that ended without clearing
    // it, so all of them go.
    const all = await browser.alarms.getAll();
    await Promise.all(
        all
            .filter((alarm) => isSearchAlarm(alarm.name))
            .map((alarm) => browser.alarms.clear(alarm.name))
    );
}

// The single end step for this round's search half. Every ending — the first
// step, a later step, a toggle-off, a failed step and the stale sweep — settles
// through here, so the result, the search flag, the badge and this round's
// alarms are always updated together: no path can end the round and leave one
// of them behind. The result is written behind the runId guard, so a callback
// from an old round records nothing on whatever round is current now.
export async function finishSearch(runId: number, result: { status: 'completed' | 'cancelled' | 'failed' | 'unconfirmed'; reason?: string }): Promise<void> {
    // The record may only be dropped once the result is durable. A transient
    // failure of the result write used to run endRun anyway, which deleted the
    // record while the result still said 'running' — and the finishSearch that
    // re-enters through runRewards' catch then found no record and recorded
    // nothing, so the search stayed "running": reported as not running, with
    // no retry, until the next round overwrote it. With the record kept, that
    // re-entry settles both the result and the record; if it fails too, the
    // stale sweep settles the round once its own deadline has passed.
    let settled = false;
    try {
        await recordResult(runId, 'search', result);
        settled = true;
    } finally {
        // The rest of the cleanup is independent of the result write — leaving
        // the flag up, the badge on or an alarm armed would outlive the round
        // and disturb the next one — so it runs whatever happened to it, each
        // step in its own try, so one failing write cannot keep the ones after
        // it from running either.
        try {
            // The cleanup is global — the badge, the short-step timer and every
            // search alarm, the new round's own included — so it may only run
            // while this round still owns the record. A late callback from a
            // stopped or replaced round is already turned away by the runId
            // guards in recordResult and endRun; letting it clean up anyway
            // would stall the round that is current now. What an old round
            // leaves behind is harmless: its alarms name it and are dropped as
            // stale, and its timer is cleared by the next schedule.
            if ((await currentRun())?.id === runId) await stopSearches();
        } finally {
            try {
                // A cancelled round — stopped, or the search toggle turned off —
                // revokes the navigation grants it handed out. Every other
                // ending leaves them, so a tab still waiting on its results
                // page may still navigate after the schedule has finished.
                if (result.status === 'cancelled') await revokeSearchGrants(runId);
            } finally {
                if (settled) {
                    // 搜索这一半收尾之后才轮到阅读。等待秒数取本轮开始时冻结的
                    // 配置，运行中改设置只影响下一轮；配置丢失时用默认值。
                    // 先安排阅读再清搜索标记：否则中间这一小段里 read 既没有
                    // 期限、搜索标记又已落下，巡检可能把健康的阅读误判为中断。
                    const config = await readConfig();
                    const delaySeconds = clampSetting('readDelay', config?.readDelay ?? DEFAULTS.readDelay);
                    try {
                        await scheduleReadingStart(runId, delaySeconds * 1000);
                    } catch {
                        // 起跑安排失败时仍要让搜索结束；阅读由巡检按兜底期限收尾。
                    } finally {
                        await endRun(runId, 'search');
                    }
                }
            }
        }
    }
}

function reasonOf(error: unknown): string {
    return error instanceof Error && error.message ? error.message : '搜索步骤执行失败';
}

// Turning "执行搜索" off stops the search half of a round that is already in
// flight — waiting for the next alarm would leave the popup claiming searches
// are still running. It does not stop the dashboard half: daily cards and claim
// keep going. Watching storage also covers the toggle being synced from another
// device.
export function watchSearchesToggle(): void {
    storage.watch<boolean>('sync:active', (isEnabled) => {
        if (isEnabled === false) void stopSearchOnly();
    });
}

async function stopSearchOnly(): Promise<void> {
    const run = await currentRun();
    if (!run?.search) {
        // No round holds the search half — still drop the alarms, the timer
        // and the badge a past round may have left behind, and the grants a
        // finished round's tabs still carry: a turned-off toggle revokes them
        // the same as a live round's.
        await stopSearches();
        await clearSearchGrants();
        return;
    }
    await finishSearch(run.id, { status: 'cancelled', reason: '已关闭搜索' });
}

// `opened` is how many search tabs this round has started, not how many points
// that earned. The popup and the toolbar badge both read it, so every step must
// persist it — including the last one, or the popup would freeze one short of
// the total. The total is the one frozen at the start of the round.
//
// The round check and the write are one queued operation: checking here and then
// queueing the write would leave a gap a stop or a new round could slip into,
// letting a stale step overwrite the new round's count. Returns false when this
// step's round is gone, and the caller must then not schedule the next step.
async function recordProgress(runId: number, opened: number, total: number): Promise<boolean> {
    const written = await writeProgressIfRunning(runId, { opened, total, isSearching: true });
    if (!written) return false;
    setSearchCountBadge(opened);
    return true;
}

// The marAuto marker tells the bing-result content script this tab was opened
// by the extension, so it may open the first organic result. It's only added
// when the user enabled "Open first result in search tabs"; manual Bing
// searches (and tabs opened with the option off) lack the marker and are left
// untouched.
async function openSearchTab(runId: number, closeTimeMs: number, windowId?: number): Promise<number | null> {
    if (!(await stillRunning(runId))) return null;
    const openFirstResult = await getStorageItem<boolean>('openFirstResult', StorageValues.SYNC);
    const query = buildSearchUrl(buildSearchQuery());
    const url = openFirstResult ? `${query}&marAuto=1` : query;
    // 冷启动时可能还没有任何窗口，create 会抛 "No current window"；探测到窗口就
    // 明确落进去，探测不到就按原来的方式创建。
    const tab = await browser.tabs.create(withWindowId({ url, active: false }, await resolveWindowId(windowId)));
    const tabId = tab.id!;
    // The tab the marker was added to is the only one that will later ask to
    // leave the results page; naming it here is what lets the background say no
    // to every other page that carries ?marAuto. That ask can arrive the
    // moment the results page has loaded, and its refusal is final — the
    // content script's guard is one-shot — so naming the tab is the first
    // thing after the create, ahead of the slower bookkeeping below, for the
    // ask to never beat the registration.
    if (openFirstResult) {
        try {
            await noteSearchTab(runId, tabId);
        } catch (error) {
            // The tab is created but its registration failed, so no listener and
            // no sweep will ever close it. Close it right here as best effort —
            // then let the original error escape, so the step settles the round
            // through the same end step as every other failure.
            await browser.tabs.remove(tabId).catch(() => {});
            throw error;
        }
    }
    return await openAndClose(runId, tabId, closeTimeMs + getRndInteger(0, 1000), openFirstResult === true);
}

// Asked through the background's message listener by the bing-result content
// script before that tab leaves the results page. Three things must hold at
// that moment: the asking tab carries a grant (the ?marAuto marker is a hint,
// not permission — the grant is recorded when the tab is opened), the round
// that granted it was not stopped, and the setting is still on (it may have
// been turned off while the tab sat on the results page). The grant outlives
// the schedule itself: the last step finishes the round the moment its tab
// opens, while the script's second ask only comes seconds later, so an
// authorization that ended with the round would refuse the last tab of every
// round — and with a one-search round, its only tab. Only a stop or a
// turned-off search toggle revokes a grant.
export async function mayOpenFirstResult(tabId: number | undefined): Promise<boolean> {
    if (tabId == null) return false;
    if ((await getStorageItem<boolean>('openFirstResult', StorageValues.SYNC)) !== true) return false;
    // A stop marks the record `stopping` before its revocation lands, so the
    // phase is checked first: a stop that is still settling already refuses.
    const run = await currentRun();
    if (run?.phase === 'stopping') return false;
    const grants = await readSearchGrants();
    return grants[String(tabId)] != null;
}

async function openAndClose(runId: number, tabId: number, closeTimeMs: number, marked: boolean): Promise<number | null> {
    // Backstop for the close below, whose timer and listener are both lost when
    // the service worker is torn down. A stop that landed while the tab was
    // being created cannot undo the tab, so it still has to be registered for
    // cleanup. A marked tab waits out its whole navigation window before the
    // close timer even starts, so that window is part of its deadline — the
    // fixed allowance alone no longer covers the tab's real lifetime, and a
    // slow-loading page would be swept mid-navigate.
    await trackTab(tabId, closeTimeMs + (marked ? FIRST_RESULT_NAV_WINDOW_MS : 0) + SEARCH_TAB_LOAD_ALLOWANCE_MS);
    if (!(await stillRunning(runId))) return null;
    function listener(updatedId: number, changeInfo: { status?: string }): void {
        if (updatedId === tabId && changeInfo.status === 'complete') {
            browser.tabs.onUpdated.removeListener(listener);
            waitAndClose(tabId, closeTimeMs, marked);
        }
    }
    browser.tabs.onUpdated.addListener(listener);
    return tabId;
}

// The close timer starts once the results page has loaded. A marked tab first
// gets its whole navigation window: the pause before the first-result jump is
// randomized, so a close inside that window would race — and usually kill —
// the jump, which is what made a zero close time never navigate and the 5s
// default do so only sometimes. Only then does the configured close time run.
// An unmarked tab is never going to navigate, so it keeps that time alone.
function waitAndClose(id: number, closeTimeMs: number, marked: boolean): void {
    const timeout = closeTimeMs <= 0 ? 500 : closeTimeMs;
    const navWindow = marked ? FIRST_RESULT_NAV_WINDOW_MS : 0;
    setTimeout(() => void closeTab(id), navWindow + Math.max(timeout - 500, 0) + getRndInteger(0, 1000));
}

async function closeTab(id: number): Promise<void> {
    await browser.tabs.get(id).then(() => browser.tabs.remove(id)).catch(() => {});
    await untrackTab(id);
}
