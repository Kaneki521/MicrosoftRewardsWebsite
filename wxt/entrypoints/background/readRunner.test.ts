// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing';
import { getStorageItem } from '@/entrypoints/hooks/useStorage';
import { StorageValues } from '@/entrypoints/enums/storageValues';
import { READ_PROGRESS_KEY, readAlarmName, readStartAlarmName, type ReadRunProgress } from '@/entrypoints/utils/readTask';
import { RESULTS_KEY, RUN_KEY, type TaskResults } from '@/entrypoints/utils/runState';
import { beginRun } from './taskRun';
import { handleReadAlarm, handleReadStartAlarm, scheduleReadingStart, startReading, stopReading } from './readRunner';
import { getReadAuth, getReadTask, submitReadActivity, type ReadSubmitResult } from './readApi';

vi.mock('./readApi', () => ({
    refreshDailyBalance: vi.fn(async () => {}),
    getReadAuth: vi.fn(),
    getReadTask: vi.fn(),
    submitReadActivity: vi.fn(),
}));

const CONFIG = { searches: 5, timeout: 60, closeTime: 5 };

function submitted(awarded: number | null, balance: number | null = null): ReadSubmitResult {
    return { awarded, balance, duplicate: false };
}

function readProgress(): Promise<ReadRunProgress | null> {
    return getStorageItem<ReadRunProgress>(READ_PROGRESS_KEY, StorageValues.LOCAL);
}

function readResult(): Promise<TaskResults | null> {
    return getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL);
}

describe('阅读任务执行器', () => {
    beforeEach(() => {
        fakeBrowser.reset();
        vi.clearAllMocks();
        vi.mocked(getReadAuth).mockResolvedValue({ refreshToken: 'refresh-token' });
        vi.mocked(submitReadActivity).mockResolvedValue(submitted(3, 100));
    });

    it('先提交第一步，再按轮次与步骤安排下一次报警', async () => {
        vi.mocked(getReadTask).mockResolvedValue({ progress: 0, max: 9 });
        const run = await beginRun(['read'], CONFIG);

        await startReading(run.id);

        expect(submitReadActivity).toHaveBeenCalledTimes(1);
        const progress = await readProgress();
        expect(progress).toMatchObject({ runId: run.id, max: 9, target: 9, submitted: 1, credited: 3, claimed: 1, isReading: true });

        const alarms = (await fakeBrowser.alarms.getAll()).map((alarm) => alarm.name);
        expect(alarms).toContain(readAlarmName(run.id, 2));
    });

    it('服务端报满也照样提交：判定只看本轮到账多少分', async () => {
        // 真实故障的回归：/dapi/me 会停在上一周期的满值（progress 9/9、complete=true），
        // 当天实际一次都没做。旧代码读到满值就“探测一次”再确认依然满值，于是整天不提交。
        vi.mocked(getReadTask).mockResolvedValue({ progress: 9, max: 9 });
        const run = await beginRun(['read'], CONFIG);

        await startReading(run.id);
        // 第一步之后只是到账 3 分，不能因为服务器说“已满”就收尾。
        expect(await getStorageItem(RUN_KEY, StorageValues.LOCAL)).not.toBeNull();
        expect((await readProgress())?.credited).toBe(3);

        await handleReadAlarm({ name: readAlarmName(run.id, 2) });
        await handleReadAlarm({ name: readAlarmName(run.id, 3) });

        expect(submitReadActivity).toHaveBeenCalledTimes(3);
        const results = await readResult();
        expect(results?.read?.status).toBe('completed');
        expect(results?.read?.reason).toContain('本轮到账 9 分');
        expect(results?.read?.reason).toContain('提交 3 次');
        expect(await getStorageItem(RUN_KEY, StorageValues.LOCAL)).toBeNull();
        expect((await fakeBrowser.alarms.getAll()).filter((alarm) => alarm.name.startsWith('readActivity'))).toHaveLength(0);
    });

    it('连续两次提交都没有到账时收尾，按本周期可能已满处理', async () => {
        vi.mocked(getReadTask).mockResolvedValue({ progress: 30, max: 30 });
        vi.mocked(submitReadActivity).mockResolvedValue(submitted(0, 50102));
        const run = await beginRun(['read'], CONFIG);

        await startReading(run.id);
        await handleReadAlarm({ name: readAlarmName(run.id, 2) });

        expect(submitReadActivity).toHaveBeenCalledTimes(2);
        const results = await readResult();
        expect(results?.read?.status).toBe('unconfirmed');
        expect(results?.read?.reason).toContain('没有到账');
        expect(results?.read?.reason).toContain('本轮到账 0 分');
    });

    it('部分到账后服务器不再加分：按本周期已满收尾，并写明本轮拿到几分', async () => {
        vi.mocked(getReadTask).mockResolvedValue({ progress: 30, max: 30 });
        const awards = [3, 3, 0, 0];
        vi.mocked(submitReadActivity).mockImplementation(async () => submitted(awards.shift() ?? 0, 50105));
        const run = await beginRun(['read'], CONFIG);

        await startReading(run.id);
        for (let step = 2; step <= 4; step += 1) {
            await handleReadAlarm({ name: readAlarmName(run.id, step) });
        }

        const results = await readResult();
        expect(results?.read?.status).toBe('completed');
        expect(results?.read?.reason).toContain('本周期已满');
        expect(results?.read?.reason).toContain('到账 6 分');
        expect(submitReadActivity).toHaveBeenCalledTimes(4);
    });

    it('提交到单轮上限仍未到账满时是结果待确认，而不是已完成', async () => {
        vi.mocked(getReadTask).mockResolvedValue({ progress: 0, max: 30 });
        vi.mocked(submitReadActivity).mockResolvedValue(submitted(1, 100));
        const run = await beginRun(['read'], CONFIG);

        await startReading(run.id);
        for (let step = 2; step <= 11; step += 1) {
            await handleReadAlarm({ name: readAlarmName(run.id, step) });
        }

        expect(submitReadActivity).toHaveBeenCalledTimes(11);
        const results = await readResult();
        expect(results?.read?.status).toBe('unconfirmed');
        expect(results?.read?.reason).toContain('已提交 11 次');
        expect(results?.read?.reason).toContain('本轮到账 11 分');
    });

    it('响应里没有点数时用账号总分差值兜底', async () => {
        vi.mocked(getReadTask).mockResolvedValue({ progress: 0, max: 30 });
        const balances = [100, 103, 106];
        vi.mocked(submitReadActivity).mockImplementation(async () => submitted(null, balances.shift() ?? 106));
        const run = await beginRun(['read'], CONFIG);

        await startReading(run.id);
        // 第一步没有基线总分，只能先记下来；第二步起差值可用。
        expect((await readProgress())?.credited).toBe(0);

        await handleReadAlarm({ name: readAlarmName(run.id, 2) });
        const progress = await readProgress();
        expect(progress?.credited).toBe(3);
        expect(progress?.noCredit).toBe(0);
        await stopReading();
    });

    it('同一报警重复到达时只提交一次', async () => {
        vi.mocked(getReadTask).mockResolvedValue({ progress: 0, max: 15 });
        const run = await beginRun(['read'], CONFIG);
        await startReading(run.id);

        await handleReadAlarm({ name: readAlarmName(run.id, 2) });
        await handleReadAlarm({ name: readAlarmName(run.id, 2) });

        expect(submitReadActivity).toHaveBeenCalledTimes(2);
    });

    it('搜索结束后按等待时间安排起跑：等待期间不提交，报警到达才开始', async () => {
        vi.mocked(getReadTask).mockResolvedValue({ progress: 0, max: 15 });
        const run = await beginRun(['read'], CONFIG);

        await scheduleReadingStart(run.id, 20000);

        expect(submitReadActivity).not.toHaveBeenCalled();
        expect(await fakeBrowser.alarms.get(readStartAlarmName(run.id))).toBeDefined();

        await handleReadStartAlarm({ name: readStartAlarmName(run.id) });

        expect(submitReadActivity).toHaveBeenCalledTimes(1);
        const progress = await readProgress();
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
        vi.mocked(getReadTask).mockResolvedValue({ progress: 0, max: 15 });
        const run = await beginRun(['read'], CONFIG);

        await scheduleReadingStart(run.id, 0);
        // 起跑不 await 网络：让挂起的 promise 跑完。
        await vi.waitFor(() => expect(submitReadActivity).toHaveBeenCalledTimes(1));

        await stopReading();
    });

    it('提交被拒时结果是失败，原因来自接口', async () => {
        vi.mocked(getReadTask).mockResolvedValue({ progress: 0, max: 30 });
        vi.mocked(submitReadActivity).mockRejectedValue(new Error('Rewards 接口返回 HTTP 500'));
        const run = await beginRun(['read'], CONFIG);

        await startReading(run.id);

        const results = await readResult();
        expect(results?.read?.status).toBe('failed');
        expect(results?.read?.reason).toContain('HTTP 500');
        expect(await getStorageItem(RUN_KEY, StorageValues.LOCAL)).toBeNull();
    });

    it('没有授权时结果是失败，并说明要去设置里授权', async () => {
        vi.mocked(getReadAuth).mockResolvedValue(null);
        const run = await beginRun(['read'], CONFIG);

        await startReading(run.id);

        expect(submitReadActivity).not.toHaveBeenCalled();
        const results = await readResult();
        expect(results?.read?.status).toBe('failed');
        expect(results?.read?.reason).toContain('未授权');
        expect(await getStorageItem(RUN_KEY, StorageValues.LOCAL)).toBeNull();
    });
});
