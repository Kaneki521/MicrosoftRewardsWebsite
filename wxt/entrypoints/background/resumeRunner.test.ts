// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing';
import { getStorageItem, setStorageItem } from '@/entrypoints/hooks/useStorage';
import { StorageValues } from '@/entrypoints/enums/storageValues';
import { localDateId } from '@/entrypoints/utils/localDate';
import { READ_PROGRESS_KEY, readAlarmName } from '@/entrypoints/utils/readTask';
import { ATTEMPTS_KEY, PROGRESS_KEY, RESULTS_KEY, RUN_KEY, type RunProgress, type TaskAttempts, type TaskResults, type TaskRunState } from '@/entrypoints/utils/runState';
import { beginRun, noteAttempt, noteDashboardStart } from './taskRun';
import { resumeStaleRound } from './resumeRunner';

const CONFIG = { searches: 5, timeout: 60, closeTime: 5 };
const TODAY = localDateId();

function readResults(): Promise<TaskResults | null> {
    return getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL);
}

function readRun(): Promise<TaskRunState | null> {
    return getStorageItem<TaskRunState>(RUN_KEY, StorageValues.LOCAL);
}

describe('浏览器重启后继续上一轮', () => {
    let created: string[];

    beforeEach(() => {
        fakeBrowser.reset();
        vi.clearAllMocks();
        created = [];
        vi.spyOn(fakeBrowser.tabs, 'create').mockImplementation(async (info: any) => {
            created.push(String(info?.url ?? ''));
            return { id: created.length } as any;
        });
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('搜索从已完成的次数接着开，不从头开始', async () => {
        await beginRun(['search'], CONFIG);
        // 重启前已经开了 3 次。
        await setStorageItem(PROGRESS_KEY, { opened: 3, total: 5, isSearching: true }, StorageValues.LOCAL);

        await resumeStaleRound((await readRun())!);

        // 只开一次，且是从第 4 次继续。
        expect(created).toHaveLength(1);
        expect(await readRun()).not.toBeNull();
        const progress = await getStorageItem<RunProgress>(PROGRESS_KEY, StorageValues.LOCAL);
        expect(progress?.opened).toBe(4);
        expect(await readResults()).toMatchObject({ search: { status: 'running' } });
    });

    it('搜索已经开满时直接按完成收尾，不再开标签', async () => {
        await beginRun(['search'], CONFIG);
        await setStorageItem(PROGRESS_KEY, { opened: 5, total: 5, isSearching: true }, StorageValues.LOCAL);

        await resumeStaleRound((await readRun())!);

        expect(created).toHaveLength(0);
        expect((await readResults())?.search?.status).toBe('completed');
    });

    it('每日活动与领取积分已经开始过的，重启后不重做并保留当天尝试', async () => {
        const run = await beginRun(['daily', 'claim'], CONFIG);
        for (const kind of ['daily', 'claim'] as const) await noteAttempt(kind, TODAY, run.id);
        // 这一轮已经碰过看板：当天不重做。
        await noteDashboardStart(run.id);

        await resumeStaleRound((await readRun())!);

        const results = await readResults();
        for (const kind of ['daily', 'claim'] as const) {
            expect(results?.[kind]?.status).toBe('unconfirmed');
            expect(results?.[kind]?.reason).toContain('浏览器已重启');
        }
        // 当天的尝试没有回滚：今天的自动检查不会再把它们做第二遍。
        const attempts = await getStorageItem<TaskAttempts>(ATTEMPTS_KEY, StorageValues.LOCAL);
        expect(attempts?.daily).toBe(TODAY);
        expect(attempts?.claim).toBe(TODAY);
        expect(await readRun()).toBeNull();
    });

    it('每日活动完全没开始时，重启后回滚当天尝试，让今天的检查还能补跑一次', async () => {
        const run = await beginRun(['daily'], CONFIG);
        await noteAttempt('daily', TODAY, run.id);
        // 没有 noteDashboardStart：这一轮还没碰过看板。

        const resumed = await resumeStaleRound((await readRun())!);

        // 轮次已经没有可继续的任务。
        expect(resumed).toBe(false);
        const results = await readResults();
        expect(results?.daily?.status).toBe('not-started');
        expect(results?.daily?.reason).toContain('任务未开始');
        // 尝试被回滚：下次自动检查会把它当成今天还没做过的任务重新安排。
        const attempts = await getStorageItem<TaskAttempts>(ATTEMPTS_KEY, StorageValues.LOCAL);
        expect(attempts?.daily).toBeUndefined();
        expect(await readRun()).toBeNull();
    });

    it('每日活动已经开始过的，重启后写待确认并保留当天尝试', async () => {
        const run = await beginRun(['daily'], CONFIG);
        await noteAttempt('daily', TODAY, run.id);
        await noteDashboardStart(run.id);

        await resumeStaleRound((await readRun())!);

        const results = await readResults();
        expect(results?.daily?.status).toBe('unconfirmed');
        expect(results?.daily?.reason).toContain('浏览器已重启');
        const attempts = await getStorageItem<TaskAttempts>(ATTEMPTS_KEY, StorageValues.LOCAL);
        expect(attempts?.daily).toBe(TODAY);
    });

    it('签到与更多活动同样按待确认收尾，不重跑', async () => {
        const run = await beginRun(['checkin', 'offers'], CONFIG);
        await noteAttempt('checkin', TODAY, run.id);
        await noteAttempt('offers', TODAY, run.id);

        await resumeStaleRound((await readRun())!);

        const results = await readResults();
        expect(results?.checkin?.status).toBe('unconfirmed');
        expect(results?.offers?.status).toBe('unconfirmed');
        const attempts = await getStorageItem<TaskAttempts>(ATTEMPTS_KEY, StorageValues.LOCAL);
        expect(attempts?.checkin).toBe(TODAY);
        expect(attempts?.offers).toBe(TODAY);
    });

    it('阅读从已认领的下一步继续，而不是从第一步重来', async () => {
        vi.useFakeTimers();
        const run = await beginRun(['read'], CONFIG);
        await setStorageItem(READ_PROGRESS_KEY, {
            runId: run.id,
            max: 30,
            target: 11,
            submitted: 5,
            claimed: 5,
            isReading: true,
            credited: 15,
            noCredit: 0,
            balance: 50100,
        }, StorageValues.LOCAL);

        await resumeStaleRound((await readRun())!);

        // 排的是第 6 步。
        const alarms = (await fakeBrowser.alarms.getAll()).map((alarm) => alarm.name);
        expect(alarms).toContain(readAlarmName(run.id, 6));
        expect(alarms).not.toContain(readAlarmName(run.id, 1));
        expect(await readRun()).not.toBeNull();
    });

    it('阅读的提交次数已经用完时按待确认收尾，不再排步骤', async () => {
        const run = await beginRun(['read'], CONFIG);
        await setStorageItem(READ_PROGRESS_KEY, {
            runId: run.id,
            max: 30,
            target: 11,
            submitted: 11,
            claimed: 11,
            isReading: true,
            credited: 27,
            noCredit: 1,
            balance: 50100,
        }, StorageValues.LOCAL);

        await resumeStaleRound((await readRun())!);

        const results = await readResults();
        expect(results?.read?.status).toBe('unconfirmed');
        expect(results?.read?.reason).toContain('已提交 11 次');
        expect(await readRun()).toBeNull();
    });

    it('搜索与阅读都还在时两项一起续跑', async () => {
        await beginRun(['search', 'read'], CONFIG);
        await setStorageItem(PROGRESS_KEY, { opened: 1, total: 5, isSearching: true }, StorageValues.LOCAL);

        await resumeStaleRound((await readRun())!);

        // 搜索继续开第 2 次。
        expect(created).toHaveLength(1);
        const progress = await getStorageItem<RunProgress>(PROGRESS_KEY, StorageValues.LOCAL);
        expect(progress?.opened).toBe(2);
        // 阅读没有本轮的进度记录：从头开始，这一轮仍在进行中。
        expect(await readRun()).not.toBeNull();
    });
});