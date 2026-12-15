// @vitest-environment node
// Same reason as dailySchedule.test.ts: background code needs no DOM, and node
// avoids the esbuild/jsdom clash WXT's `#imports` transform triggers.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing';
import { openDailyRewards } from './dailyRewards';
import { beginRun } from './taskRun';
import { getStorageItem } from '@/entrypoints/hooks/useStorage';
import { StorageValues } from '@/entrypoints/enums/storageValues';
import { RESULTS_KEY, type TaskResults } from '@/entrypoints/utils/runState';
import { closeRewardsPage, openRewardsPage, probeCards } from './rewardsPage';

// 页面复核默认“读不到”：走原来的结果，不影响下面这些焦点相关的用例。
vi.mock('./rewardsPage', () => ({
    openRewardsPage: vi.fn(async () => null),
    closeRewardsPage: vi.fn(async () => {}),
    probeCards: vi.fn(async () => null),
}));

// The dashboard tab id every mock here hands out, and the tab the user was on
// before the round started.
const DASHBOARD_ID = 7;
const USER_TAB_ID = 3;

interface FocusedRound {
    runId: number;
    // Listeners the visit registered on runtime.onMessage; a dashboardDone
    // through them is what finishes the round.
    messages: Array<(message: unknown, sender: unknown) => void>;
    // Listeners registered on tabs.onCreated; firing one is how the dashboard
    // page opens a daily-set search tab.
    created: Array<(tab: unknown) => void>;
    // Every tabs.update call, as (tabId, active) pairs.
    updates: Array<{ tabId: number; active: boolean }>;
    // Moves the user's focus: what tabs.query answers for "active tab of the
    // last focused window" from here on.
    setActive(tabId: number | undefined): void;
}

// captureListeners, same workaround as dailySchedule.test.ts: several browser
// events are unimplemented stubs in fake-browser whose addListener throws.
function captureListeners(target: object, method: string): Array<(...args: unknown[]) => void> {
    const listeners: Array<(...args: unknown[]) => void> = [];
    vi.spyOn(target as Record<string, (...args: unknown[]) => unknown>, method).mockImplementation((listener: unknown) => {
        listeners.push(listener as (...args: unknown[]) => void);
    });
    return listeners;
}

// Starts a dashboard-only round with the browser calls it makes under test
// control. The user begins on USER_TAB_ID; the dashboard opens as DASHBOARD_ID.
async function startDashboardRound(): Promise<FocusedRound> {
    const messages = captureListeners(fakeBrowser.runtime.onMessage, 'addListener');
    vi.spyOn(fakeBrowser.runtime.onMessage, 'removeListener').mockImplementation(() => {});
    const created = captureListeners(fakeBrowser.tabs.onCreated, 'addListener');
    vi.spyOn(fakeBrowser.tabs.onCreated, 'removeListener').mockImplementation(() => {});
    captureListeners(fakeBrowser.tabs.onRemoved, 'addListener');
    vi.spyOn(fakeBrowser.tabs.onRemoved, 'removeListener').mockImplementation(() => {});

    vi.spyOn(fakeBrowser.tabs, 'create').mockResolvedValue({ id: DASHBOARD_ID } as any);
    vi.spyOn(fakeBrowser.tabs, 'remove').mockResolvedValue(undefined as any);
    vi.spyOn(fakeBrowser.tabs, 'get').mockResolvedValue({ id: 99 } as any);
    vi.spyOn(fakeBrowser.tabs, 'sendMessage').mockResolvedValue(undefined as any);

    let activeTabId: number | undefined = USER_TAB_ID;
    vi.spyOn(fakeBrowser.tabs, 'query').mockImplementation(async () => (
        activeTabId == null ? [] : [{ id: activeTabId }] as any
    ));

    const updates: Array<{ tabId: number; active: boolean }> = [];
    // The spy's inferred type picks the one-argument overload of tabs.update,
    // while the code under test always passes (tabId, updateProperties); rest
    // arguments accept either shape.
    vi.spyOn(fakeBrowser.tabs, 'update').mockImplementation(async (...args: unknown[]) => {
        updates.push({ tabId: args[0] as number, active: Boolean((args[1] as { active?: boolean })?.active) });
        return {} as any;
    });

    const run = await beginRun(['daily'], { searches: 5, timeout: 60, closeTime: 5 });
    void openDailyRewards(run.id, { doDailySet: true, doClaim: false });
    // The visit registers its listeners and reads the starting tab inside the
    // same call; let that settle before the test moves the focus around.
    for (let i = 0; i < 20 && messages.length === 0; i += 1) await vi.advanceTimersByTimeAsync(0);

    return {
        runId: run.id,
        messages,
        created,
        updates,
        setActive: (tabId: number | undefined) => {
            activeTabId = tabId;
        },
    };
}

function reportDone(round: FocusedRound, daily: { status: string; reason?: string } = { status: 'completed' }): void {
    round.messages.forEach((listener) => listener(
        { action: 'dashboardDone', runId: round.runId, daily },
        { tab: { id: DASHBOARD_ID } }
    ));
}

// finish() closes the tab and writes the results across several awaited steps;
// one timer turn flushes the microtasks between them, so take a couple.
async function flush(): Promise<void> {
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(0);
}

describe('openDailyRewards 结束与子页面的焦点处理', () => {
    beforeEach(() => {
        fakeBrowser.reset();
        vi.restoreAllMocks();
        // 模块级 mock 的调用次数不会随 restoreAllMocks 清掉，这里显式清零。
        vi.clearAllMocks();
        // The visit arms long safety timers nothing here waits on.
        vi.useFakeTimers();
        vi.mocked(openRewardsPage).mockResolvedValue(null);
        vi.mocked(probeCards).mockResolvedValue(null);
    });
    afterEach(() => vi.useRealTimers());

    // 「已点击 3 张卡片，页面没有完成标记」这类含糊结果，用 /earn 上
    // 「每日连续打卡活动」卡片的「活动: a/b」复核，给出确定结论。
    it('页面显示活动 3/3 时把含糊的日常活动结果改为已完成', async () => {
        vi.mocked(openRewardsPage).mockResolvedValue({ tabId: 88, owned: true });
        vi.mocked(probeCards).mockResolvedValue({ checkin: null, dailySet: { done: 3, total: 3 } });
        const round = await startDashboardRound();

        reportDone(round, { status: 'unconfirmed', reason: '已点击 3 张卡片，页面没有完成标记' });
        await flush();

        const results = await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL);
        expect(results?.daily?.status).toBe('completed');
        expect(results?.daily?.reason).toContain('3/3');
        // 复核用的页面是自己开的，读完关掉。
        expect(closeRewardsPage).toHaveBeenCalled();
    });

    it('页面显示活动 2/3 时如实写明还差一个', async () => {
        vi.mocked(openRewardsPage).mockResolvedValue({ tabId: 88, owned: true });
        vi.mocked(probeCards).mockResolvedValue({ checkin: null, dailySet: { done: 2, total: 3 } });
        const round = await startDashboardRound();

        reportDone(round, { status: 'unconfirmed', reason: '已点击 3 张卡片，页面没有完成标记' });
        await flush();

        const results = await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL);
        expect(results?.daily?.status).toBe('unconfirmed');
        expect(results?.daily?.reason).toContain('2/3');
        expect(results?.daily?.reason).toContain('还差 1 个');
    });

    it('已经有确定结论的结果不再复核', async () => {
        vi.mocked(openRewardsPage).mockResolvedValue({ tabId: 88, owned: true });
        vi.mocked(probeCards).mockResolvedValue({ checkin: null, dailySet: { done: 1, total: 3 } });
        const round = await startDashboardRound();

        reportDone(round, { status: 'completed' });
        await flush();

        expect(probeCards).not.toHaveBeenCalled();
        const results = await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL);
        expect(results?.daily?.status).toBe('completed');
    });

    // A09: the round used to reactivate the pre-round tab unconditionally, so
    // a user who had switched away on purpose was pulled back. The restore now
    // asks first and only moves a user who is still on the dashboard.
    it('用户焦点仍在活动页时，结束后回到任务开始前的标签页', async () => {
        const round = await startDashboardRound();
        // The user never switched: the dashboard is still the active tab.
        round.setActive(DASHBOARD_ID);

        reportDone(round);
        await flush();

        expect(round.updates).toContainEqual({ tabId: USER_TAB_ID, active: true });
        expect((await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL))?.daily?.status).toBe('completed');
    });

    it('用户已切换到别的标签页时，结束后不抢回原来的标签页', async () => {
        const round = await startDashboardRound();
        // The user moved to another tab (another window reads the same: the
        // last focused window no longer has the dashboard active).
        round.setActive(9);

        reportDone(round);
        await flush();

        expect(round.updates).toEqual([]);
        expect((await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL))?.daily?.status).toBe('completed');
    });

    // A09 review of the child-tab focus handling: the snap-back keeps an
    // uninterrupted run foregrounded (the SPA must stay rendered to keep
    // clicking), but it no longer fires for a user who already switched away —
    // the focus check accepts only the dashboard itself or the search tab that
    // just took the foreground.
    it('子页面刚抢走前台时，把活动页拉回前台', async () => {
        const round = await startDashboardRound();
        // The newly opened search tab is now the active one.
        round.setActive(99);

        round.created.forEach((listener) => listener({ id: 99, openerTabId: DASHBOARD_ID }));
        await flush();

        expect(round.updates).toContainEqual({ tabId: DASHBOARD_ID, active: true });
    });

    it('用户已切到别的标签页时，子页面不再把活动页拉回前台', async () => {
        const round = await startDashboardRound();
        round.setActive(9);

        round.created.forEach((listener) => listener({ id: 99, openerTabId: DASHBOARD_ID }));
        await flush();

        expect(round.updates).toEqual([]);
    });
});
