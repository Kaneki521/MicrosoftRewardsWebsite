// @vitest-environment node
import { beforeEach, describe, expect, it } from 'vitest';
import { fakeBrowser } from 'wxt/testing';
import { getStorageItem } from '@/entrypoints/hooks/useStorage';
import { StorageValues } from '@/entrypoints/enums/storageValues';
import { DEBUG_LOG_KEY, clearDebugLog, debugLogSnapshot, logEvent, readDebugLog } from './debugLog';

describe('运行记录', () => {
    beforeEach(() => {
        fakeBrowser.reset();
    });

    it('按时间顺序追加，并带上分类、事件与上下文', async () => {
        await logEvent('round', 'round.start', { runId: 42, d: { kinds: 'search+offers' } });
        await logEvent('offers', 'offers.click.done', { runId: 42, d: { clicked: 2, planned: 3 } });

        const entries = await readDebugLog();
        expect(entries).toHaveLength(2);
        expect(entries[0]).toMatchObject({ k: 'round', ev: 'round.start', runId: 42 });
        expect(entries[1].d).toEqual({ clicked: 2, planned: 3 });
        expect(entries[1].t).toBeGreaterThanOrEqual(entries[0].t);
    });

    it('超过容量时丢最早的，保留最近的一段', async () => {
        for (let i = 0; i < 305; i += 1) await logEvent('task', `e${i}`, { d: { i } });

        const entries = await readDebugLog();
        expect(entries).toHaveLength(300);
        // 最早的 5 条被丢掉。
        expect(entries[0].ev).toBe('e5');
        expect(entries[entries.length - 1].ev).toBe('e304');
    });

    it('快照只给最近若干条，供诊断导出使用', async () => {
        for (let i = 0; i < 10; i += 1) await logEvent('alarm', `a${i}`, {});

        const snapshot = await debugLogSnapshot(3);
        expect(snapshot.map((entry) => entry.ev)).toEqual(['a7', 'a8', 'a9']);
    });

    it('可以清空', async () => {
        await logEvent('sweep', 'sweep.done', {});
        await clearDebugLog();

        expect(await readDebugLog()).toEqual([]);
        expect(await getStorageItem(DEBUG_LOG_KEY, StorageValues.LOCAL)).toEqual([]);
    });

    it('写失败不抛出，也不影响调用方', async () => {
        // 让存储写入抛错，模拟配额满或被限流。
        const original = fakeBrowser.storage.local.set;
        (fakeBrowser.storage.local as unknown as { set: unknown }).set = () => Promise.reject(new Error('quota'));

        await expect(logEvent('task', 'task.result', {})).resolves.toBeUndefined();

        (fakeBrowser.storage.local as unknown as { set: unknown }).set = original;
    });
});