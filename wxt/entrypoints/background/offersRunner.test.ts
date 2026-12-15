// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing';
import { getStorageItem } from '@/entrypoints/hooks/useStorage';
import { StorageValues } from '@/entrypoints/enums/storageValues';
import { RESULTS_KEY, RUN_KEY, type TaskResults, type TaskRunState } from '@/entrypoints/utils/runState';
import { ATTEMPTS_KEY } from '@/entrypoints/utils/runState';
import { localDateId } from '@/entrypoints/utils/localDate';
import { DEBUG_LOG_KEY, type DebugLogEntry as LogEntry } from '@/entrypoints/utils/debugLog';
import { beginRun, noteAttempt, noteOffersDeadline } from './taskRun';
import { handleOffersWatch, openOffers } from './offersRunner';
import { CLEANUP_ALARM } from './cleanupAlarm';

const CONFIG = { searches: 5, timeout: 60, closeTime: 5 };

// 生产代码第三参取 tab.url，这里用最小形状并放宽类型以匹配真实签名。
type NavListener = (tabId: number, change: { status?: string }, info: { url?: string }) => void;
let navListeners: NavListener[] = [];

function captureNavListeners(): NavListener[] {
    navListeners = [];
    vi.spyOn(fakeBrowser.tabs.onUpdated, 'addListener').mockImplementation(((listener: NavListener) => {
        navListeners.push(listener);
    }) as never);
    vi.spyOn(fakeBrowser.tabs.onUpdated, 'removeListener').mockImplementation(() => {});
    return navListeners;
}

function fireNav(tabId: number, status: string, url: string): void {
    const tab = { id: tabId, url } as never;
    (globalThis as unknown as { __tabUrls: Map<number, string> }).__tabUrls?.set(tabId, url);
    for (const l of navListeners) l(tabId, { status }, tab);
}

function readResult(): Promise<TaskResults | null> {
    return getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL);
}

// 页面“加载完成”：直接调用已捕获的监听器（captureNavListeners 之后 trigger
// 被 mock 吞掉），并把标签页地址同步给 fake-browser 的 get。
async function completeLoad(tabId: number, url = 'https://rewards.bing.com/earn'): Promise<void> {
    fireNav(tabId, 'complete', url);
    await vi.advanceTimersByTimeAsync(1000);
}

describe('更多活动的后台调度', () => {
    let created: number[];
    let removed: number[];
    let sent: { tabId: number; message: unknown }[];

    beforeEach(() => {
        fakeBrowser.reset();
        vi.clearAllMocks();
        vi.useFakeTimers();
        // 捕获 onUpdated 监听器：测试通过 captureNavListeners 直接驱动导航事件。
        captureNavListeners();
        created = [];
        removed = [];
        sent = [];
        let next = 100;
        // 登记每个标签页的当前地址，供生产代码的 tabs.get 判定去向。
        const tabUrls = new Map<number, string>();
        (globalThis as unknown as { __tabUrls: Map<number, string> }).__tabUrls = tabUrls;
        vi.spyOn(fakeBrowser.tabs, 'create').mockImplementation(async (info: any) => {
            const id = next++;
            created.push(id);
            tabUrls.set(id, String(info?.url ?? ''));
            return { id, url: info?.url } as any;
        });
        vi.spyOn(fakeBrowser.tabs, 'get').mockImplementation(async (tabId: number) => {
            const url = tabUrls.get(tabId);
            return url === undefined ? (undefined as never) : ({ id: tabId, url } as never);
        });
        vi.spyOn(fakeBrowser.tabs, 'remove').mockImplementation(async (tabIds: number | number[]) => {
            for (const id of Array.isArray(tabIds) ? tabIds : [tabIds]) removed.push(id);
        });
        vi.spyOn(fakeBrowser.tabs, 'reload').mockResolvedValue(undefined as never);
        vi.spyOn(fakeBrowser.tabs, 'sendMessage').mockImplementation(async (tabId: number, message: unknown) => {
            sent.push({ tabId, message });
            return undefined as never;
        });
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('停留时间到了先关掉卡片打开的标签页，再刷新核对', async () => {
        const run = await beginRun(['offers'], CONFIG);
        const pending = openOffers(run.id, 10);
        await vi.advanceTimersByTimeAsync(0);
        const rewardsTab = created[0];
        await completeLoad(rewardsTab);

        // 内容脚本报告「点了 2 张」，并说明这两个标签页是点卡片时新开的。
        fakeBrowser.tabs.onCreated.trigger({ id: 1001, openerTabId: rewardsTab } as never);
        fakeBrowser.tabs.onCreated.trigger({ id: 1002, openerTabId: rewardsTab } as never);
        // 不是本页打开的标签页不应被关闭。
        fakeBrowser.tabs.onCreated.trigger({ id: 2001, openerTabId: 999 } as never);
        fakeBrowser.runtime.onMessage.trigger({
            action: 'offersClicked',
            runId: run.id,
            outcome: {
                plan: { cards: [{ title: '周中拼图', points: 5 }, { title: '甲', points: 5 }], skipped: [] },
                clicked: 2,
            },
        }, { tab: { id: rewardsTab } } as never);

        // 停留时间从点击那一刻算起：内容脚本报告时已用掉 1.5 秒。
        await vi.advanceTimersByTimeAsync(8500);
        expect(removed).toEqual(expect.arrayContaining([1001, 1002]));
        expect(removed).not.toContain(2001);
        // 关完子标签页后刷新 Rewards 页，准备核对。
        expect(fakeBrowser.tabs.reload).toHaveBeenCalledWith(rewardsTab);

        // 刷新后的页面加载完成，核对消息发出；让它返回结果，本轮才结束。
        await completeLoad(rewardsTab);
        fakeBrowser.runtime.onMessage.trigger({
            action: 'offersVerified',
            runId: run.id,
            outcome: { unfinished: [], completed: 2, total: 2 },
        }, { tab: { id: rewardsTab } } as never);
        await vi.advanceTimersByTimeAsync(10);
        await pending;
    });

    it('没有可点的卡片时按无需执行收尾，并说明跳过了多少张', async () => {
        const run = await beginRun(['offers'], CONFIG);
        const pending = openOffers(run.id, 10);
        await vi.advanceTimersByTimeAsync(0);
        const rewardsTab = created[0];
        await completeLoad(rewardsTab);

        fakeBrowser.runtime.onMessage.trigger({
            action: 'offersClicked',
            runId: run.id,
            outcome: { plan: { cards: [], skipped: [{ title: '完成此拼图', reason: '已完成' }] }, clicked: 0 },
        }, { tab: { id: rewardsTab } } as never);
        await vi.advanceTimersByTimeAsync(10);
        await pending;

        const results = await readResult();
        expect(results?.offers?.status).toBe('not-needed');
        expect(results?.offers?.reason).toContain('已跳过 1 张');
        expect(await getStorageItem(RUN_KEY, StorageValues.LOCAL)).toBeNull();
        expect(removed).toContain(rewardsTab);
    });

    it('核对后全部显示已完成时写「已完成」', async () => {
        const run = await beginRun(['offers'], CONFIG);
        const pending = openOffers(run.id, 3);
        await vi.advanceTimersByTimeAsync(0);
        const rewardsTab = created[0];
        await completeLoad(rewardsTab);

        fakeBrowser.runtime.onMessage.trigger({
            action: 'offersClicked',
            runId: run.id,
            outcome: { plan: { cards: [{ title: '周中拼图', points: 5 }], skipped: [] }, clicked: 1 },
        }, { tab: { id: rewardsTab } } as never);
        await vi.advanceTimersByTimeAsync(2000);
        // 刷新后的页面再次加载完成，再发核对消息。
        await completeLoad(rewardsTab);
        expect(sent.some((entry) => (entry.message as { step?: string }).step === 'verify')).toBe(true);

        fakeBrowser.runtime.onMessage.trigger({
            action: 'offersVerified',
            runId: run.id,
            outcome: { unfinished: [], completed: 1, total: 1 },
        }, { tab: { id: rewardsTab } } as never);
        await vi.advanceTimersByTimeAsync(10);
        await pending;

        const results = await readResult();
        expect(results?.offers?.status).toBe('completed');
        expect(results?.offers?.reason).toContain('全部显示已完成');
        expect(results?.offers?.reason).toContain('周中拼图');
    });

    it('仍有卡片未完成时写「结果待确认」并列出名字', async () => {
        const run = await beginRun(['offers'], CONFIG);
        const pending = openOffers(run.id, 3);
        await vi.advanceTimersByTimeAsync(0);
        const rewardsTab = created[0];
        await completeLoad(rewardsTab);

        fakeBrowser.runtime.onMessage.trigger({
            action: 'offersClicked',
            runId: run.id,
            outcome: { plan: { cards: [{ title: '甲', points: 5 }, { title: '乙', points: 5 }], skipped: [] }, clicked: 2 },
        }, { tab: { id: rewardsTab } } as never);
        await vi.advanceTimersByTimeAsync(2000);
        await completeLoad(rewardsTab);

        fakeBrowser.runtime.onMessage.trigger({
            action: 'offersVerified',
            runId: run.id,
            outcome: { unfinished: ['乙'], completed: 0, total: 2 },
        }, { tab: { id: rewardsTab } } as never);
        await vi.advanceTimersByTimeAsync(10);
        await pending;

        const results = await readResult();
        expect(results?.offers?.status).toBe('unconfirmed');
        expect(results?.offers?.reason).toContain('1 个显示已完成');
        expect(results?.offers?.reason).toContain('乙');
        expect(results?.offers?.reason).toContain('停留秒数');
    });

    it('开跑就挂上巡检与看门狗，并把整轮期限写进轮次记录', async () => {
        const run = await beginRun(['offers'], CONFIG);
        const pending = openOffers(run.id, 10);
        await vi.advanceTimersByTimeAsync(0);

        const alarms = (await fakeBrowser.alarms.getAll()).map((alarm) => alarm.name);
        // 巡检：后台被回收后靠它按期限判中断（以前只有阅读会挂）。
        expect(alarms).toContain(CLEANUP_ALARM);
        // 看门狗：一次性耐久报警。
        expect(alarms.some((name) => name.startsWith('offersWatch:'))).toBe(true);

        const state = await getStorageItem<TaskRunState>(RUN_KEY, StorageValues.LOCAL);
        expect(state?.offersTabId).toBe(created[0]);
        expect(state?.offersDeadline).toBeGreaterThan(Date.now());

        // 收尾时看门狗被清掉。
        await completeLoad(created[0]);
        fakeBrowser.runtime.onMessage.trigger({
            action: 'offersClicked',
            runId: run.id,
            outcome: { plan: { cards: [], skipped: [] }, clicked: 0 },
        }, { tab: { id: created[0] } } as never);
        await vi.advanceTimersByTimeAsync(10);
        await pending;

        const after = (await fakeBrowser.alarms.getAll()).map((alarm) => alarm.name);
        expect(after.some((name) => name.startsWith('offersWatch:'))).toBe(false);
    });

    it('看门狗到点时本轮还在跑，按中断收尾并回滚当天尝试', async () => {
        const run = await beginRun(['offers'], CONFIG);
        await noteAttempt('offers', localDateId(), run.id);
        const pending = openOffers(run.id, 10);
        await vi.advanceTimersByTimeAsync(0);
        // 不触发页面加载：模拟后台在等页面时被回收，只剩下写好的期限。

        await handleOffersWatch({ name: `offersWatch:${run.id}` });
        await vi.advanceTimersByTimeAsync(10);

        const results = await readResult();
        expect(results?.offers?.status).toBe('unconfirmed');
        expect(results?.offers?.reason).toContain('后台中断');
        // 当天尝试还回去：下一次自动检查还能补跑一次。
        const attempts = await getStorageItem<Record<string, string>>(ATTEMPTS_KEY, StorageValues.LOCAL);
        expect(attempts?.offers).toBeUndefined();
        expect(await getStorageItem<TaskRunState>(RUN_KEY, StorageValues.LOCAL)).toBeNull();

        // 清掉仍在等待的那个 Promise：推进足够长的时间让各段超时依次到期。
        await vi.advanceTimersByTimeAsync(400000);
        await pending.catch(() => {});
    });

    it('点击期间的进度消息会把期限往后推，且不结束这一次往返', async () => {
        const run = await beginRun(['offers'], CONFIG);
        const pending = openOffers(run.id, 10);
        await vi.advanceTimersByTimeAsync(0);
        const rewardsTab = created[0];
        await completeLoad(rewardsTab);

        // 把期限缩短到只剩 5 秒，模拟“点击已经进行了一会儿”。
        await noteOffersDeadline(run.id, Date.now() + 5000);
        const before = (await getStorageItem<TaskRunState>(RUN_KEY, StorageValues.LOCAL))?.offersDeadline ?? 0;

        // 内容脚本点完一张就报一次进度。
        fakeBrowser.runtime.onMessage.trigger({
            action: 'offersProgress',
            runId: run.id,
            clicked: 1,
            total: 3,
        }, { tab: { id: rewardsTab } } as never);
        await vi.advanceTimersByTimeAsync(10);

        const after = await getStorageItem<TaskRunState>(RUN_KEY, StorageValues.LOCAL);
        // 期限被推后：后台因此不会在等结果时被判成中断。
        expect(after?.offersDeadline ?? 0).toBeGreaterThan(before);
        // 这一次往返还没结束：结果仍是“进行中”。
        expect((await readResult())?.offers?.status).toBe('running');

        // 真正点完后再回报结果，本轮才结束。
        fakeBrowser.runtime.onMessage.trigger({
            action: 'offersClicked',
            runId: run.id,
            outcome: { plan: { cards: [], skipped: [] }, clicked: 0 },
        }, { tab: { id: rewardsTab } } as never);
        await vi.advanceTimersByTimeAsync(10);
        await pending;
        expect((await readResult())?.offers?.status).toBe('not-needed');
    });

    it('等待点击结果时页面刷新且一直没回来：写明「未回到积分赚取页」', async () => {
        const run = await beginRun(['offers'], CONFIG);
        const pending = openOffers(run.id, 10);
        await vi.advanceTimersByTimeAsync(0);
        const rewardsTab = created[0];
        await completeLoad(rewardsTab);

        // 页面发生跳转（没有 complete 事件），30 秒内一直没有回来。
        fireNav(rewardsTab, 'loading', 'https://www.bing.com/spotlight/x');
        await vi.advanceTimersByTimeAsync(10);
        await vi.advanceTimersByTimeAsync(30000);
        await pending;

        const results = await readResult();
        expect(results?.offers?.status).toBe('unconfirmed');
        expect(results?.offers?.reason).toContain('跳转后迟迟没有回到积分赚取页');
    });

    it('点击中页面跳去别的地址：中止并写明去向', async () => {
        const run = await beginRun(['offers'], CONFIG);
        const pending = openOffers(run.id, 10);
        await vi.advanceTimersByTimeAsync(0);
        const rewardsTab = created[0];
        await completeLoad(rewardsTab);

        fakeBrowser.runtime.onMessage.trigger({
            action: 'offersProgress',
            runId: run.id,
            clicked: 1,
            total: 3,
            event: 'ok',
            title: '甲',
        }, { tab: { id: rewardsTab } } as never);
        fireNav(rewardsTab, 'loading', 'https://www.microsoft.com/store');
        await vi.advanceTimersByTimeAsync(10);
        // 跳转的页面加载完成：最终地址不是 /earn，判定为跳去了别处。
        fireNav(rewardsTab, 'complete', 'https://www.microsoft.com/store');
        await vi.advanceTimersByTimeAsync(10);
        await pending;

        const results = await readResult();
        expect(results?.offers?.status).toBe('unconfirmed');
        expect(results?.offers?.reason).toContain('跳转到了别的地址');
        const log = await getStorageItem<LogEntry[]>(DEBUG_LOG_KEY, StorageValues.LOCAL) ?? [];
        expect(log.some((entry) => entry.ev === 'offers.navigate.away' && entry.d?.url === 'https://www.microsoft.com/store')).toBe(true);
    });

    it('看门狗对已经结束的轮次不做任何事', async () => {
        const run = await beginRun(['offers'], CONFIG);
        const pending = openOffers(run.id, 10).catch(() => {});
        await vi.advanceTimersByTimeAsync(0);

        const before = await readResult();
        await handleOffersWatch({ name: `offersWatch:${run.id}` });
        const after = await readResult();

        expect(after).toEqual(before);
        await vi.advanceTimersByTimeAsync(400000);
        await pending;
    });
});