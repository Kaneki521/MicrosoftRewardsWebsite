// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing';
import { getStorageItem } from '@/entrypoints/hooks/useStorage';
import { StorageValues } from '@/entrypoints/enums/storageValues';
import { RESULTS_KEY, RUN_KEY, type TaskResults } from '@/entrypoints/utils/runState';
import { beginRun } from './taskRun';
import { openOffers } from './offersRunner';

const CONFIG = { searches: 5, timeout: 60, closeTime: 5 };

function readResult(): Promise<TaskResults | null> {
    return getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL);
}

// 页面“加载完成”：真实事件是 tabs.onUpdated 的 complete，这里直接触发它。
async function completeLoad(tabId: number): Promise<void> {
    fakeBrowser.tabs.onUpdated.trigger(tabId, { status: 'complete' } as never, { id: tabId } as never);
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
        created = [];
        removed = [];
        sent = [];
        let next = 100;
        vi.spyOn(fakeBrowser.tabs, 'create').mockImplementation(async (info: any) => {
            const id = next++;
            created.push(id);
            return { id, url: info?.url } as any;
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
});