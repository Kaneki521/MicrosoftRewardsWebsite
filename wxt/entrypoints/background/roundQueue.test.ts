// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fakeBrowser } from 'wxt/testing';
import { getStorageItem, setStorageItem } from '@/entrypoints/hooks/useStorage';
import { StorageValues } from '@/entrypoints/enums/storageValues';
import { RUN_KEY, orderedTaskStages, type TaskKind, type TaskRunState } from '@/entrypoints/utils/runState';
import { beginRun, claimNextStage, endRun, requestStop, setRoundProgressHandler } from './taskRun';

const CONFIG = { searches: 5, timeout: 60, closeTime: 5 };

describe('轮次顺序队列', () => {
    beforeEach(() => {
        fakeBrowser.reset();
        setRoundProgressHandler(() => {});
    });

    afterEach(() => {
        setRoundProgressHandler(() => {});
    });

    it('阶段顺序固定：签到、更多活动、每日活动+领取、搜索、阅读', () => {
        expect(orderedTaskStages(['read', 'search', 'claim', 'offers', 'checkin', 'daily'])).toEqual([
            ['checkin'],
            ['offers'],
            ['daily', 'claim'],
            ['search'],
            ['read'],
        ]);
    });

    it('同一时刻只取得到一个阶段，前一项收尾后才轮到下一项', async () => {
        const run = await beginRun(['search', 'daily', 'claim', 'read', 'checkin', 'offers'], CONFIG);
        const seen: TaskKind[][] = [];

        for (let guard = 0; guard < 10; guard += 1) {
            const stage = await claimNextStage(run.id);
            if (!stage) break;
            seen.push(stage);
            // 当前阶段未结束，再取只能得到 null。
            expect(await claimNextStage(run.id)).toBeNull();
            for (const kind of stage) await endRun(run.id, kind);
            if (!(await getStorageItem<TaskRunState>(RUN_KEY, StorageValues.LOCAL))) break;
        }

        expect(seen).toEqual([['checkin'], ['offers'], ['daily', 'claim'], ['search'], ['read']]);
        expect(await getStorageItem<TaskRunState>(RUN_KEY, StorageValues.LOCAL)).toBeNull();
    });

    it('每日活动与领取积分同属一个阶段，两者都收尾后才推进', async () => {
        const run = await beginRun(['daily', 'claim', 'search'], CONFIG);

        expect(await claimNextStage(run.id)).toEqual(['daily', 'claim']);
        await endRun(run.id, 'daily');
        expect(await claimNextStage(run.id)).toBeNull();
        await endRun(run.id, 'claim');
        expect(await claimNextStage(run.id)).toEqual(['search']);
    });

    it('停止后清空队列，收尾当前任务也不会再启动下一项', async () => {
        const run = await beginRun(['checkin', 'offers', 'search'], CONFIG);
        expect(await claimNextStage(run.id)).toEqual(['checkin']);
        await requestStop();

        await endRun(run.id, 'checkin');

        expect(await claimNextStage(run.id)).toBeNull();
    });

    it('重复收尾同一任务不会重复推进队列', async () => {
        let calls = 0;
        setRoundProgressHandler(() => { calls += 1; });
        const run = await beginRun(['checkin', 'offers'], CONFIG);
        await claimNextStage(run.id);

        await endRun(run.id, 'checkin');
        await endRun(run.id, 'checkin');
        await Promise.resolve();

        expect(calls).toBe(1);
    });

    it('旧轮次记录没有队列时，按剩余任务补出顺序', async () => {
        await setStorageItem(RUN_KEY, {
            id: 50,
            phase: 'running',
            search: true,
            daily: false,
            claim: false,
            read: true,
            checkin: false,
            offers: true,
            startedAt: Date.now(),
        }, StorageValues.LOCAL);

        expect(await claimNextStage(50)).toEqual(['offers']);
        await endRun(50, 'offers');
        expect(await claimNextStage(50)).toEqual(['search']);
    });
});