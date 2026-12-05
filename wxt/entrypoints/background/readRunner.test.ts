// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing';
import { getStorageItem } from '@/entrypoints/hooks/useStorage';
import { StorageValues } from '@/entrypoints/enums/storageValues';
import { READ_PROGRESS_KEY, readAlarmName, readStartAlarmName, type ReadRunProgress } from '@/entrypoints/utils/readTask';
import { RESULTS_KEY, RUN_KEY, type TaskResults } from '@/entrypoints/utils/runState';
import { beginRun } from './taskRun';
import { handleReadAlarm, handleReadStartAlarm, scheduleReadingStart, startReading, stopReading } from './readRunner';
import { getReadAuth, getReadTask, submitReadActivity } from './readApi';

vi.mock('./readApi', () => ({
    getReadAuth: vi.fn(),
    getReadTask: vi.fn(),
    submitReadActivity: vi.fn(),
}));

const CONFIG = { searches: 5, timeout: 60, closeTime: 5 };

describe('阅读任务执行器', () => {
    beforeEach(() => {
        fakeBrowser.reset();
        vi.clearAllMocks();
        vi.mocked(getReadAuth).mockResolvedValue({ refreshToken: 'refresh-token' });
        vi.mocked(submitReadActivity).mockResolvedValue(undefined);
    });

    it('先提交第一步，再按轮次与步骤安排下一次报警', async () => {
        vi.mocked(getReadTask).mockResolvedValue({ progress: 0, max: 2 });
        const run = await beginRun(['read'], CONFIG);

        await startReading(run.id);

        expect(submitReadActivity).toHaveBeenCalledTimes(1);
        const progress = await getStorageItem<ReadRunProgress>(READ_PROGRESS_KEY, StorageValues.LOCAL);
        expect(progress).toMatchObject({ runId: run.id, baseline: 0, target: 2, submitted: 1, claimed: 1, isReading: true });

        const alarms = (await fakeBrowser.alarms.getAll()).map((alarm) => alarm.name);
        expect(alarms).toContain(readAlarmName(run.id, 2));
    });

    it('提交后读到满值即完成：积分目标是 max，不是提交次数', async () => {
        let points = 0;
        vi.mocked(getReadTask).mockImplementation(async () => ({ progress: points, max: 2 }));
        vi.mocked(submitReadActivity).mockImplementation(async () => {
            points = 2;
        });
        const run = await beginRun(['read'], CONFIG);
        await startReading(run.id);

        // 2 分的 offer 一次提交就该到顶，不必凑满 2 次提交。
        expect(submitReadActivity).toHaveBeenCalledTimes(1);
        const results = await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL);
        expect(results?.read?.status).toBe('completed');
        expect(results?.read?.reason).toContain('2/2');
        expect(await getStorageItem(RUN_KEY, StorageValues.LOCAL)).toBeNull();

        const progress = await getStorageItem<ReadRunProgress>(READ_PROGRESS_KEY, StorageValues.LOCAL);
        expect(progress?.isReading).toBe(false);
        expect((await fakeBrowser.alarms.getAll()).filter((alarm) => alarm.name.startsWith('readActivity'))).toHaveLength(0);
    });

    it('每步之后重读服务器进度，按真实积分走完 30/30（baseline 3 分不被当成 3 次提交）', async () => {
        // 12-01 的回归：起跑时服务器已经 3/30，旧代码把 3 + submitted 与 11 比，
        // 提交 8 次就收工，剩下的 3 分整整丢了一轮。这里 3 分只是积分。
        let points = 3;
        vi.mocked(getReadTask).mockImplementation(async () => ({ progress: points, max: 30 }));
        vi.mocked(submitReadActivity).mockImplementation(async () => {
            points = Math.min(30, points + 3);
        });
        const run = await beginRun(['read'], CONFIG);
        await startReading(run.id);

        for (let step = 2; step <= 11; step += 1) {
            if ((await getStorageItem(RUN_KEY, StorageValues.LOCAL)) == null) break;
            await handleReadAlarm({ name: readAlarmName(run.id, step) });
        }

        const results = await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL);
        expect(results?.read?.status).toBe('completed');
        expect(results?.read?.reason).toContain('30/30');
        // 3 分 + 9 次 × 3 分 = 30 分，刚好到顶；提交次数并没有被积分起点缩短。
        expect(submitReadActivity).toHaveBeenCalledTimes(9);
    });

    it('提交到单轮上限仍未满时是结果待确认，而不是已完成', async () => {
        let points = 0;
        vi.mocked(getReadTask).mockImplementation(async () => ({ progress: points, max: 30 }));
        vi.mocked(submitReadActivity).mockImplementation(async () => {
            points += 1;
        });
        const run = await beginRun(['read'], CONFIG);
        await startReading(run.id);

        for (let step = 2; step <= 11; step += 1) {
            await handleReadAlarm({ name: readAlarmName(run.id, step) });
        }

        expect(submitReadActivity).toHaveBeenCalledTimes(11);
        const results = await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL);
        expect(results?.read?.status).toBe('unconfirmed');
        expect(results?.read?.reason).toContain('已提交 11 次');
        expect(results?.read?.reason).toContain('11/30');
    });

    it('同一报警重复到达时只提交一次', async () => {
        vi.mocked(getReadTask).mockResolvedValue({ progress: 0, max: 5 });
        const run = await beginRun(['read'], CONFIG);
        await startReading(run.id);

        await handleReadAlarm({ name: readAlarmName(run.id, 2) });
        await handleReadAlarm({ name: readAlarmName(run.id, 2) });

        expect(submitReadActivity).toHaveBeenCalledTimes(2);
    });

    it('搜索结束后按等待时间安排起跑：等待期间不提交，报警到达才开始', async () => {
        vi.mocked(getReadTask).mockResolvedValue({ progress: 0, max: 5 });
        const run = await beginRun(['read'], CONFIG);

        await scheduleReadingStart(run.id, 20000);

        expect(submitReadActivity).not.toHaveBeenCalled();
        expect(await fakeBrowser.alarms.get(readStartAlarmName(run.id))).toBeDefined();

        await handleReadStartAlarm({ name: readStartAlarmName(run.id) });

        expect(submitReadActivity).toHaveBeenCalledTimes(1);
        const progress = await getStorageItem<ReadRunProgress>(READ_PROGRESS_KEY, StorageValues.LOCAL);
        expect(progress).toMatchObject({ runId: run.id, isReading: true, submitted: 1 });
        await stopReading();
    });

    it('停止会清掉等待中的起跑报警', async () => {
        const run = await beginRun(['read'], CONFIG);
        await scheduleReadingStart(run.id, 20000);
        expect(await fakeBrowser.alarms.get(readStartAlarmName(run.id))).toBeDefined();

        await stopReading();

        expect(await fakeBrowser.alarms.get(readStartAlarmName(run.id))).toBeUndefined();
    });

    it('等待时间为 0 时直接开始', async () => {
        vi.mocked(getReadTask).mockResolvedValue({ progress: 0, max: 5 });
        const run = await beginRun(['read'], CONFIG);

        await scheduleReadingStart(run.id, 0);
        // 起跑不 await 网络：让挂起的 promise 跑完。
        await vi.waitFor(() => expect(submitReadActivity).toHaveBeenCalledTimes(1));

        await stopReading();
    });

    it('服务器确实已完成时，用一次探测提交确认后写明已完成', async () => {
        vi.mocked(getReadTask).mockResolvedValue({ progress: 30, max: 30 });
        const run = await beginRun(['read'], CONFIG);

        await startReading(run.id);

        // 满值不能只看一眼就信：探测提交一次，进度仍在满值才收尾。
        expect(submitReadActivity).toHaveBeenCalledTimes(1);
        const results = await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL);
        expect(results?.read?.status).toBe('completed');
        expect(results?.read?.reason).toContain('30/30');
        expect(results?.read?.reason).toContain('探测');
        expect(await getStorageItem(RUN_KEY, StorageValues.LOCAL)).toBeNull();
    });

    it('服务器报满但实际是残留值时，探测后继续把这一轮跑完', async () => {
        let points = 0;
        let reads = 0;
        vi.mocked(getReadTask).mockImplementation(async () => {
            reads += 1;
            // 起跑读到的是前一天残留的满值，之后读到的是真实进度。
            return reads === 1 ? { progress: 30, max: 30 } : { progress: points, max: 30 };
        });
        vi.mocked(submitReadActivity).mockImplementation(async () => {
            points = Math.min(30, points + 3);
        });
        const run = await beginRun(['read'], CONFIG);

        await startReading(run.id);

        const progress = await getStorageItem<ReadRunProgress>(READ_PROGRESS_KEY, StorageValues.LOCAL);
        expect(progress).toMatchObject({ runId: run.id, submitted: 1, current: 3, isReading: true });
        expect(await getStorageItem(RUN_KEY, StorageValues.LOCAL)).not.toBeNull();
        expect(await fakeBrowser.alarms.get(readAlarmName(run.id, 2))).toBeDefined();

        await handleReadAlarm({ name: readAlarmName(run.id, 2) });
        expect(submitReadActivity).toHaveBeenCalledTimes(2);
        await stopReading();
    });

    it('探测提交被拒时按结果待确认收尾，留给结果行重试', async () => {
        vi.mocked(getReadTask).mockResolvedValue({ progress: 30, max: 30 });
        vi.mocked(submitReadActivity).mockRejectedValue(new Error('服务器拒绝了这次提交'));
        const run = await beginRun(['read'], CONFIG);

        await startReading(run.id);

        const results = await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL);
        expect(results?.read?.status).toBe('unconfirmed');
        expect(results?.read?.reason).toContain('30/30');
        expect(results?.read?.reason).toContain('探测');
    });

    it('没有授权时结果是失败，并说明要去设置里授权', async () => {
        vi.mocked(getReadAuth).mockResolvedValue(null);
        const run = await beginRun(['read'], CONFIG);

        await startReading(run.id);

        expect(submitReadActivity).not.toHaveBeenCalled();
        const results = await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL);
        expect(results?.read?.status).toBe('failed');
        expect(results?.read?.reason).toContain('未授权');
        expect(await getStorageItem(RUN_KEY, StorageValues.LOCAL)).toBeNull();
    });
});
