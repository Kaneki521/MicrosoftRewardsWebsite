// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing';
import { getStorageItem, setStorageItem } from '@/entrypoints/hooks/useStorage';
import { StorageValues } from '@/entrypoints/enums/storageValues';
import { localDateId } from '@/entrypoints/utils/localDate';
import { RESULTS_KEY, RUN_KEY, type TaskResults } from '@/entrypoints/utils/runState';
import { ATTEMPTS_KEY } from '@/entrypoints/utils/runState';
import { beginRun } from './taskRun';
import { CHECKIN_STATE_KEY, startCheckin, type CheckinState } from './checkinRunner';
import { getReadAuth, getStreakLastCheckin, submitCheckin } from './readApi';

vi.mock('./readApi', () => ({
    refreshDailyBalance: vi.fn(async () => {}),
    getReadAuth: vi.fn(),
    submitCheckin: vi.fn(),
    getStreakLastCheckin: vi.fn(),
}));

const CONFIG = { searches: 5, timeout: 60, closeTime: 5 };
const TODAY = localDateId();
const YESTERDAY = '2026-12-06';

function readState(): Promise<CheckinState | null> {
    return getStorageItem<CheckinState>(CHECKIN_STATE_KEY, StorageValues.LOCAL);
}

function readResult(): Promise<TaskResults | null> {
    return getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL);
}

describe('每日签到执行器', () => {
    beforeEach(() => {
        fakeBrowser.reset();
        vi.clearAllMocks();
        vi.mocked(getReadAuth).mockResolvedValue({ refreshToken: 'test-refresh-token' });
        vi.mocked(submitCheckin).mockResolvedValue({ awarded: 5, balance: 50128, duplicate: false });
        // 默认「昨天签的」：今天还没签。个别用例会改这个返回值。
        vi.mocked(getStreakLastCheckin).mockResolvedValue(YESTERDAY);
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('签到成功后写明本次到账分数，并记下当天的状态', async () => {
        const run = await beginRun(['checkin'], CONFIG);

        await startCheckin(run.id);

        const results = await readResult();
        expect(results?.checkin?.status).toBe('completed');
        expect(results?.checkin?.reason).toContain('+5 分');
        expect(results?.checkin?.reason).toContain('50128');
        expect(await readState()).toMatchObject({ date: TODAY, attempts: 1, points: 5, done: true });
        expect(await getStorageItem(RUN_KEY, StorageValues.LOCAL)).toBeNull();
    });

    it('今天已经签到过就不再发请求', async () => {
        await setStorageItem(CHECKIN_STATE_KEY, { date: TODAY, attempts: 1, points: 5, done: true }, StorageValues.LOCAL);
        const run = await beginRun(['checkin'], CONFIG);

        await startCheckin(run.id);

        expect(submitCheckin).not.toHaveBeenCalled();
        const results = await readResult();
        expect(results?.checkin?.status).toBe('not-needed');
        expect(results?.checkin?.reason).toContain('+5 分');
    });

    it('p=0 且 streak 显示今天已签时按已签到处理，不重试', async () => {
        vi.mocked(submitCheckin).mockResolvedValue({ awarded: 0, balance: 50123, duplicate: false });
        // 提交前的检查说「昨天」，提交后再读变成「今天」——服务端记下了这次签到。
        vi.mocked(getStreakLastCheckin).mockResolvedValueOnce(YESTERDAY).mockResolvedValue(TODAY);
        const run = await beginRun(['checkin'], CONFIG);

        await startCheckin(run.id);

        expect(submitCheckin).toHaveBeenCalledTimes(1);
        const results = await readResult();
        expect(results?.checkin?.status).toBe('not-needed');
        expect(results?.checkin?.reason).toContain('已经签到');
        expect(await readState()).toMatchObject({ date: TODAY, attempts: 1, done: true });
    });

    it('p=0 但 streak 不是今天（客户端版本过旧）时按待确认收尾，并回滚当天尝试', async () => {
        vi.mocked(submitCheckin).mockResolvedValue({ awarded: 0, balance: 50123, duplicate: false });
        vi.mocked(getStreakLastCheckin).mockResolvedValue(YESTERDAY);
        const run = await beginRun(['checkin'], CONFIG);

        await startCheckin(run.id);

        const results = await readResult();
        expect(results?.checkin?.status).toBe('unconfirmed');
        expect(results?.checkin?.reason).toContain('没有加分');
        expect(await readState()).toMatchObject({ date: TODAY, done: false });
        // 撤回当天自动尝试：后面的检查还能再试一次。
        const attempts = await getStorageItem<Record<string, string>>(ATTEMPTS_KEY, StorageValues.LOCAL);
        expect(attempts?.checkin).toBeUndefined();
    });

    it('streak 显示今天已签时连请求都不发', async () => {
        vi.mocked(getStreakLastCheckin).mockResolvedValue(TODAY);
        const run = await beginRun(['checkin'], CONFIG);

        await startCheckin(run.id);

        expect(submitCheckin).not.toHaveBeenCalled();
        const results = await readResult();
        expect(results?.checkin?.status).toBe('not-needed');
        expect(results?.checkin?.reason).toContain('服务端显示');
    });

    it('强制重试会忽略今天已签，直接再提交一次', async () => {
        await setStorageItem(CHECKIN_STATE_KEY, { date: TODAY, attempts: 1, points: 5, done: true }, StorageValues.LOCAL);
        vi.mocked(getStreakLastCheckin).mockResolvedValue(TODAY);
        const run = await beginRun(['checkin'], CONFIG);

        await startCheckin(run.id, { force: true });

        expect(submitCheckin).toHaveBeenCalledTimes(1);
        const results = await readResult();
        expect(results?.checkin?.status).toBe('completed');
    });

    it('失败时按当天次数上限重试，用完就报失败', async () => {
        vi.useFakeTimers();
        vi.mocked(submitCheckin).mockRejectedValue(new Error('网络请求失败'));
        const run = await beginRun(['checkin'], CONFIG);

        const pending = startCheckin(run.id);
        await vi.advanceTimersByTimeAsync(20000);
        await pending;

        expect(submitCheckin).toHaveBeenCalledTimes(3);
        const results = await readResult();
        expect(results?.checkin?.status).toBe('failed');
        expect(results?.checkin?.reason).toContain('网络请求失败');
        expect(await readState()).toMatchObject({ date: TODAY, attempts: 3, done: false });
    });

    it('第一次失败、第二次成功时按成功收尾', async () => {
        vi.useFakeTimers();
        vi.mocked(submitCheckin)
            .mockRejectedValueOnce(new Error('网络请求失败'))
            .mockResolvedValue({ awarded: 5, balance: 50128, duplicate: false });
        const run = await beginRun(['checkin'], CONFIG);

        const pending = startCheckin(run.id);
        await vi.advanceTimersByTimeAsync(10000);
        await pending;

        expect(submitCheckin).toHaveBeenCalledTimes(2);
        const results = await readResult();
        expect(results?.checkin?.status).toBe('completed');
        expect(await readState()).toMatchObject({ attempts: 2, points: 5, done: true });
    });

    it('今天次数用完时不再发请求', async () => {
        await setStorageItem(CHECKIN_STATE_KEY, { date: TODAY, attempts: 3, points: 0, done: false }, StorageValues.LOCAL);
        const run = await beginRun(['checkin'], CONFIG);

        await startCheckin(run.id);

        expect(submitCheckin).not.toHaveBeenCalled();
        const results = await readResult();
        expect(results?.checkin?.status).toBe('unconfirmed');
        expect(results?.checkin?.reason).toContain('3 次');
    });

    it('没有授权时结果是失败，并提示去设置里授权', async () => {
        vi.mocked(getReadAuth).mockResolvedValue(null);
        const run = await beginRun(['checkin'], CONFIG);

        await startCheckin(run.id);

        expect(submitCheckin).not.toHaveBeenCalled();
        const results = await readResult();
        expect(results?.checkin?.status).toBe('failed');
        expect(results?.checkin?.reason).toContain('未授权');
        expect(await readState()).toBeNull();
    });
});
