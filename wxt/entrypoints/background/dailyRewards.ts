import { browser } from 'wxt/browser';
import { getRndInteger } from '@/entrypoints/utils/helpers';
import { trackTab, untrackTab } from './tabCleanup';
import { resolveWindowId, withWindowId } from './tabWindow';
import { currentRun, endRun, isRunStopping, noteDashboardStart, noteDashboardTab, recordResult, settleUnresolved } from './taskRun';
import type { TaskKind, TaskResult, TaskStatus } from '@/entrypoints/utils/runState';
import { DASHBOARD_MAX_LIFETIME_MS } from '@/entrypoints/utils/runState';
import { closeRewardsPage, openRewardsPage, probeCards } from './rewardsPage';
import { logEvent } from '@/entrypoints/utils/debugLog';

// A daily-set search tab is closed a random few seconds after it finishes
// loading (so the search registers before we close it).
const DAILY_LINK_MIN_LINGER_MS = 2000;
const DAILY_LINK_MAX_LINGER_MS = 5000;
// Fallback: close a daily-set tab this long after it opened even if it never
// reports "complete".
const DAILY_LINK_HARD_CLOSE_MS = 20000;
// Give up waiting on the dashboard to load rather than leaving the promise
// pending forever when the tab is closed (by the user or by `finish`) or the
// load event never arrives.
const DASHBOARD_LOAD_TIMEOUT_MS = 30000;

export interface DashboardJobs {
    doDailySet: boolean;
    doClaim: boolean;
}

// Opens the rewards dashboard and tells the content script which of its jobs to
// run: clicking the daily-set cards (that click is what credits the points) and
// pressing "Ready to claim". The dashboard is opened ACTIVE: browsers pause
// rendering/timers in hidden tabs, so the SPA won't render its daily-set grid or
// its claim flyout — nor keep the click loop running — unless the tab is
// visible. When done we send the user back to the tab they were on — unless
// they switched away themselves, in which case their choice stays. Each
// daily-set click opens a search in its own tab (auto-closed shortly after it
// loads); if such a tab grabs focus we snap it back to the dashboard so it
// stays rendered.
export async function openDailyRewards(runId: number, jobs: DashboardJobs, windowId?: number): Promise<void> {
    const previousActiveTabId = await getActiveTabId();
    if (await isRunStopping(runId)) {
        await closeOut(runId, startedKinds(jobs), undefined);
        return;
    }

    // Record that the visit began before the tab exists, so a startup that
    // abandons this round in the gap does not treat daily/claim as never run.
    await noteDashboardStart(runId);
    // 冷启动时可能还没有任何窗口，create 会抛 "No current window"；探测到窗口就
    // 明确落进去，探测不到就按原来的方式创建。
    const tab = await browser.tabs.create(
        withWindowId({ url: 'https://rewards.bing.com/dashboard', active: true }, await resolveWindowId(windowId))
    );
    const dashboardId = tab.id!;
    // A stop that arrived while the tab was being created cannot undo it. The tab
    // is still registered, and finish() — which stays armed — closes it.
    if (await isRunStopping(runId)) {
        await trackTab(dashboardId, DASHBOARD_MAX_LIFETIME_MS);
        await closeOwnedTab(runId, dashboardId);
        await closeOut(runId, startedKinds(jobs), undefined);
        return;
    }
    // The `finish` timer below is the precise close; this is the backstop for
    // when the service worker is torn down before it ever fires. The record also
    // carries the tab id and deadline, so a sweep after a restart can settle this
    // round from its own page instead of guessing from any open Rewards tab.
    await trackTab(dashboardId, DASHBOARD_MAX_LIFETIME_MS);
    await noteDashboardTab(runId, dashboardId, Date.now() + DASHBOARD_MAX_LIFETIME_MS);

    function onCreated(created: { id?: number; openerTabId?: number }): void {
        if (created.openerTabId !== dashboardId || created.id == null) return;
        const childTabId = created.id;
        // Keep the dashboard foregrounded so it stays rendered and keeps
        // clicking; the search tab still loads in the background and credits.
        // A09: the snap-back is for an uninterrupted run only — the check asks
        // whether the focus is still with this round (the dashboard itself, or
        // the search tab that just opened and took the foreground). A user who
        // switched to another tab keeps the page they chose, as the README
        // states; whether the SPA keeps clicking from a background tab is
        // unverified, which is why an uninterrupted run stays foregrounded.
        void (async () => {
            const activeTabId = await getActiveTabId();
            if (activeTabId === dashboardId || activeTabId === childTabId) {
                browser.tabs.update(dashboardId, { active: true }).catch(() => {});
            }
        })();
        closeDailyTabAfterLoad(created.id);
    }
    browser.tabs.onCreated.addListener(onCreated);

    let done = false;
    const dashboardKinds = startedKinds(jobs);
    let lifetimeTimer: ReturnType<typeof setTimeout> | undefined;

    function finish(reported?: DashboardReport): void {
        if (done) return;
        done = true;
        browser.runtime.onMessage.removeListener(doneListener);
        browser.tabs.onCreated.removeListener(onCreated);
        browser.tabs.onRemoved.removeListener(onRemoved);
        clearInterval(stopWatch);
        clearTimeout(lifetimeTimer);
        // The id was captured when this round opened the tab, and this function
        // still runs up to 90s after a stop. The remove happens before closeOut
        // drops the daily and claim records, which is what keeps a new round
        // from starting and taking the same id.
        void (async () => {
            // Read the focus before the dashboard below closes: once it is gone
            // the browser activates a neighbouring tab, and "not the dashboard"
            // would stop meaning "the user moved away". Only a user still on
            // the dashboard is sent back to the tab they were on when the round
            // started; one who switched to another tab — or another window —
            // keeps the page they chose (A09). Two trade-offs are deliberate:
            // the read is async, so a user who switches in the short window
            // between it and the close below is snapped back once — there is no
            // cheap way to tell that switch from any other — and a failed
            // query returns undefined, which conservatively skips the restore
            // and leaves the browser's own neighbour activation in place.
            const stillOnDashboard = await getActiveTabId() === dashboardId;
            await closeOwnedTab(runId, dashboardId);
            if (previousActiveTabId != null && stillOnDashboard) {
                browser.tabs.update(previousActiveTabId, { active: true }).catch(() => {});
            }
            await closeOut(runId, dashboardKinds, reported);
        })();
    }

    // A message only counts when it names this round and comes from this round's
    // dashboard tab. A page left open from the previous round, or the same page
    // reporting twice, cannot write into the round that is running now.
    function doneListener(message: DashboardReport, sender: { tab?: { id?: number } }): void {
        if (message.action !== 'dashboardDone') return;
        if (message.runId !== runId || sender.tab?.id !== dashboardId) return;
        finish(message);
    }
    // The content script re-reads the run record before each click and stops
    // clicking once the phase is `stopping`. This watch is what closes the
    // dashboard after that, including when the script is already gone and will
    // never send dashboardDone.
    const stopWatch = setInterval(() => {
        void isRunStopping(runId).then((stopping) => {
            if (stopping) finish();
        });
    }, 250);
    browser.runtime.onMessage.addListener(doneListener);
    // Registered before the load wait on purpose. A tab the user closes while it
    // is still loading never reaches `complete`, so a listener added after that
    // wait would miss the close and the round would stay `running`.
    function onRemoved(closedId: number): void {
        if (closedId === dashboardId) finish();
    }
    browser.tabs.onRemoved.addListener(onRemoved);
    // If the worker was asleep and this listener is gone, the tracked-tab sweep
    // still closes the page. This timer is the in-worker copy of that deadline:
    // a visit that never reports is recorded as unconfirmed, not left running.
    lifetimeTimer = setTimeout(finish, DASHBOARD_MAX_LIFETIME_MS);

    // Not awaited. The close listener and the lifetime timer above are already
    // armed, so a tab closed while this wait is pending still ends the round.
    void waitForDashboardLoad(dashboardId, () => {
        browser.tabs
            .sendMessage(dashboardId, { action: 'runDashboard', runId, ...jobs })
            .catch(() => finish());
    }, finish);
}

function waitForDashboardLoad(dashboardId: number, onLoaded: () => void, onTimeout: () => void): Promise<void> {
    return new Promise<void>((resolve) => {
        let isSettled = false;
        function settle(): void {
            if (isSettled) return;
            isSettled = true;
            browser.tabs.onUpdated.removeListener(loadListener);
            clearTimeout(giveUpTimer);
            resolve();
        }
        function loadListener(updatedId: number, changeInfo: { status?: string }): void {
            if (updatedId !== dashboardId || changeInfo.status !== 'complete') return;
            browser.tabs.onUpdated.removeListener(loadListener);
            setTimeout(() => {
                onLoaded();
                settle();
            }, 300);
        }
        browser.tabs.onUpdated.addListener(loadListener);
        // Loading never finished. Waiting longer only keeps the round `running`;
        // the timeout records the tasks as unconfirmed and closes the tab.
        const giveUpTimer = setTimeout(() => {
            settle();
            onTimeout();
        }, DASHBOARD_LOAD_TIMEOUT_MS);
    });
}

function startedKinds(jobs: DashboardJobs): TaskKind[] {
    const kinds: TaskKind[] = [];
    if (jobs.doDailySet) kinds.push('daily');
    if (jobs.doClaim) kinds.push('claim');
    return kinds;
}

interface DashboardReport {
    action?: string;
    runId?: number;
    daily?: TaskResult;
    claim?: TaskResult;
}

// A report names the tasks it actually ran. A task it leaves out — because the
// page was closed, the script never answered, or the wait expired — is
// unconfirmed. A result that was already written (stop, for instance) is kept.
// Once the round is stopping, a late report cannot replace that cancelled result
// with completed: the page has not been asked to finish, and a script on that
// page must not be able to write a success the round did not confirm.
async function closeOut(runId: number, kinds: TaskKind[], reported?: DashboardReport): Promise<void> {
    const stopping = await isRunStopping(runId);
    for (const kind of kinds) {
        const given = stopping ? undefined : (kind === 'daily' ? reported?.daily : reported?.claim);
        const result = given ?? (stopping
            ? { status: 'cancelled' as TaskStatus, reason: '已停止' }
            : { status: 'unconfirmed' as TaskStatus, reason: reported ? '页面未返回该项结果' : '页面未在时限内返回结果' });
        // 每日活动的结果原来是「点了几张卡片，页面没有完成标记」——点到卡片不等于
        // 做完。这里再用 /earn 上「每日连续打卡活动」卡片的「活动: a/b」复核一次，
        // 能读到就给出确定结论，读不到就保留原来的结果。
        await recordResult(runId, kind, kind === 'daily' ? await verifiedDaily(runId, result) : result);
        await endRun(runId, kind);
    }
    await settleUnresolved(runId, kinds, { status: 'unconfirmed', reason: '页面未在时限内返回结果' });
}

// 只有“点过卡片但没有完成标记”这一类含糊结果才需要复核；已经有确定结论的不动。
async function verifiedDaily(runId: number, result: TaskResult): Promise<TaskResult> {
    if (result.status !== 'unconfirmed') return result;

    const page = await openRewardsPage(runId, undefined, 'daily').catch(() => null);
    if (!page) return result;
    try {
        const probe = await probeCards(runId, page).catch(() => null);
        const card = probe?.dailySet;
        if (!card) return result;
        await logEvent('task', 'daily.page.verify', { runId, d: { done: card.done, total: card.total } });
        if (card.done >= card.total) {
            return { status: 'completed', reason: `页面显示日常活动 ${card.done}/${card.total} 已完成` };
        }
        return {
            status: 'unconfirmed',
            reason: `页面显示日常活动 ${card.done}/${card.total}，还差 ${card.total - card.done} 个`,
        };
    } finally {
        await closeRewardsPage(page).catch(() => {});
    }
}

// tabs.remove takes an id, and Chrome reuses an id once its tab is gone. The
// daily and claim records are what keep a new round out until this close. If
// they are already gone, the id may belong to something else and is left open.
async function closeOwnedTab(runId: number, tabId: number): Promise<void> {
    const run = await currentRun();
    const stillThisRound = run?.id === runId && Boolean(run.daily || run.claim);
    if (stillThisRound) {
        // No await between the check and remove(). beginRun cannot start another
        // round while this record exists, so the id cannot have been reused yet.
        // remove() rejects when the tab is already gone; that rejection is the
        // "already closed" case and is ignored.
        void browser.tabs.remove(tabId).catch(() => {});
    }
    await untrackTab(tabId);
}

async function getActiveTabId(): Promise<number | undefined> {
    try {
        const tabs = await browser.tabs.query({ active: true, lastFocusedWindow: true });
        return tabs[0]?.id;
    } catch {
        return undefined;
    }
}

// Close a daily-set search tab a random few seconds after it finishes loading,
// with a hard cap in case it never reports "complete".
function closeDailyTabAfterLoad(tabId: number): void {
    void trackTab(tabId, DAILY_LINK_HARD_CLOSE_MS);
    let closed = false;
    function close(): void {
        if (closed) return;
        closed = true;
        browser.tabs.onUpdated.removeListener(loadListener);
        browser.tabs.get(tabId).then(() => browser.tabs.remove(tabId)).catch(() => {});
        void untrackTab(tabId);
    }
    function loadListener(updatedId: number, changeInfo: { status?: string }): void {
        if (updatedId === tabId && changeInfo.status === 'complete') {
            browser.tabs.onUpdated.removeListener(loadListener);
            setTimeout(close, getRndInteger(DAILY_LINK_MIN_LINGER_MS, DAILY_LINK_MAX_LINGER_MS));
        }
    }
    browser.tabs.onUpdated.addListener(loadListener);
    setTimeout(close, DAILY_LINK_HARD_CLOSE_MS);
}
