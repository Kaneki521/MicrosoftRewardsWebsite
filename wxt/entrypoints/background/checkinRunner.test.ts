// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing';
import { getStorageItem, setStorageItem } from '@/entrypoints/hooks/useStorage';
import { StorageValues } from '@/entrypoints/enums/storageValues';
import { localDateId } from '@/entrypoints/utils/localDate';
import { RESULTS_KEY, RUN_KEY, type TaskResults } from '@/entrypoints/utils/runState';
import { ATTEMPTS_KEY } from '@/entrypoints/utils/runState';
import { beginRun, noteAttempt } from './taskRun';
import { CHECKIN_STATE_KEY, startCheckin, type CheckinState } from './checkinRunner';
import { getReadAuth, getStreakLastCheckin, submitCheckin } from './readApi';
import { closeRewardsPage, openRewardsPage, probeCards } from './rewardsPage';

vi.mock('./readApi', () => ({
    refreshDailyBalance: vi.fn(async () => {}),
    getReadAuth: vi.fn(),
    submitCheckin: vi.fn(),
    getStreakLastCheckin: vi.fn(),
}));

// 页面读取单独测：默认让它「读不到」，这样下面这些用例走的是原来的接口判据
// （等价于站点改版、或没有窗口开页时的行为）。
vi.mock('./rewardsPage', () => ({
    openRewardsPage: vi.fn(async () => null),
    closeRewardsPage: vi.fn(async () => {}),
    probeCards: vi.fn(async () => null),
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

describe('每日签到：用 /earn 的打卡卡片做判据', () => {
    const signed = (streakDays: number) => ({
        signedToday: true,
        progress: 1,
        target: 1,
        streakDays,
        dayOf: streakDays,
        cycle: 7,
    });
    const todo = (streakDays: number) => ({
        signedToday: false,
        progress: 0,
        target: 1,
        streakDays,
        dayOf: streakDays,
        cycle: 7,
    });

    beforeEach(() => {
        fakeBrowser.reset();
        vi.clearAllMocks();
        vi.mocked(getReadAuth).mockResolvedValue({ refreshToken: 'test-refresh-token' });
        vi.mocked(getStreakLastCheckin).mockResolvedValue(YESTERDAY);
        vi.mocked(openRewardsPage).mockResolvedValue({ tabId: 77, owned: true });
        vi.mocked(closeRewardsPage).mockResolvedValue(undefined);
    });

    it('页面显示今天已签到：一次请求都不发，直接「无需执行」', async () => {
        vi.mocked(probeCards).mockResolvedValue({ checkin: signed(1), dailySet: null });
        const run = await beginRun(['checkin'], CONFIG);

        await startCheckin(run.id);

        expect(submitCheckin).not.toHaveBeenCalled();
        const results = await readResult();
        expect(results?.checkin?.status).toBe('not-needed');
        expect(results?.checkin?.reason).toContain('页面显示今天已签到');
        expect(results?.checkin?.reason).toContain('连续 1 天');
        // 自己开的页面收尾时关掉。
        expect(closeRewardsPage).toHaveBeenCalledWith({ tabId: 77, owned: true });
    });

    it('页面说没签时照常提交，服务器判据优先于页面', async () => {
        vi.mocked(probeCards).mockResolvedValue({ checkin: todo(2), dailySet: null });
        vi.mocked(getStreakLastCheckin).mockResolvedValue(TODAY);
        const run = await beginRun(['checkin'], CONFIG);

        await startCheckin(run.id);

        // 服务端 streak 说今天已签，提交前就被拦住，不发请求。
        expect(submitCheckin).not.toHaveBeenCalled();
        const results = await readResult();
        expect(results?.checkin?.status).toBe('not-needed');
        expect(results?.checkin?.reason).toContain('服务端显示今天已经签到过了');
    });

    it('提交没有加分但刷新后页面已打卡：按已完成收尾', async () => {
        vi.mocked(probeCards)
            .mockResolvedValueOnce({ checkin: todo(1), dailySet: null })
            .mockResolvedValueOnce({ checkin: signed(2), dailySet: null });
        vi.mocked(submitCheckin).mockResolvedValue({ awarded: 0, balance: 50128, duplicate: false });
        const run = await beginRun(['checkin'], CONFIG);

        await startCheckin(run.id);

        const results = await readResult();
        expect(results?.checkin?.status).toBe('completed');
        expect(results?.checkin?.reason).toContain('页面确认已记录');
        expect(results?.checkin?.reason).toContain('连续 2 天');
        expect(await readState()).toMatchObject({ done: true });
    });

    it('提交没有加分且刷新后页面仍未打卡：按待确认收尾并回滚当天尝试', async () => {
        vi.mocked(probeCards)
            .mockResolvedValueOnce({ checkin: todo(1), dailySet: null })
            .mockResolvedValueOnce({ checkin: todo(1), dailySet: null });
        vi.mocked(submitCheckin).mockResolvedValue({ awarded: 0, balance: 50128, duplicate: false });
        const run = await beginRun(['checkin'], CONFIG);
        await noteAttempt('checkin', TODAY, run.id);

        await startCheckin(run.id);

        const results = await readResult();
        expect(results?.checkin?.status).toBe('unconfirmed');
        expect(results?.checkin?.reason).toContain('仍显示签到 0/1');
        const attempts = await getStorageItem<Record<string, string>>(ATTEMPTS_KEY, StorageValues.LOCAL);
        expect(attempts?.checkin).toBeUndefined();
    });

    it('页面读不到时退回接口判据，行为与旧逻辑一致', async () => {
        vi.mocked(probeCards).mockResolvedValue(null);
        vi.mocked(submitCheckin).mockResolvedValue({ awarded: 5, balance: 50133, duplicate: false });
        const run = await beginRun(['checkin'], CONFIG);

        await startCheckin(run.id);

        const results = await readResult();
        expect(results?.checkin?.status).toBe('completed');
        expect(results?.checkin?.reason).toContain('+5 分');
    });
});
