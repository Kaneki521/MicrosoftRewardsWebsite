// @vitest-environment node
import { beforeEach, describe, expect, it } from 'vitest';
import { fakeBrowser } from 'wxt/testing';
import { getStorageItem, setStorageItem } from '@/entrypoints/hooks/useStorage';
import { StorageValues } from '@/entrypoints/enums/storageValues';
import { localDateId } from '@/entrypoints/utils/localDate';
import {
    DAILY_POINTS_KEY,
    normalizedDailyPoints,
    readDailyPoints,
    recordBalance,
    todayPoints,
} from './dailyPoints';

const TODAY = localDateId();
const YESTERDAY = '2026-12-06';

describe('今日积分统计', () => {
    beforeEach(() => fakeBrowser.reset());

    it('当天第一次读到的总分成为基线，之后只更新当前值', async () => {
        await recordBalance(50123);
        const first = await readDailyPoints();
        expect(first).toMatchObject({ date: TODAY, baseline: 50123, current: 50123 });

        await recordBalance(50128);
        const second = await readDailyPoints();
        expect(second).toMatchObject({ date: TODAY, baseline: 50123, current: 50128 });
        // 基线时刻不变，当前时刻更新。
        expect(second?.baselineAt).toBe(first?.baselineAt);
        expect(second?.currentAt).toBeGreaterThanOrEqual(first?.currentAt ?? 0);
    });

    it('总分没变化时不重复写存储', async () => {
        await recordBalance(50123);
        const before = await getStorageItem(DAILY_POINTS_KEY, StorageValues.LOCAL);

        await recordBalance(50123);
        const after = await getStorageItem(DAILY_POINTS_KEY, StorageValues.LOCAL);

        expect(after).toEqual(before);
    });

    it('换日之后旧记录失效，重新取基线', async () => {
        await setStorageItem(
            DAILY_POINTS_KEY,
            { date: YESTERDAY, baseline: 50000, baselineAt: 1, current: 50100, currentAt: 2 },
            StorageValues.LOCAL
        );

        expect(await todayPoints()).toBeNull();

        await recordBalance(50123);
        const points = await readDailyPoints();
        expect(points).toMatchObject({ date: TODAY, baseline: 50123, current: 50123 });
    });

    it('todayPoints 给出今天的净增', async () => {
        await recordBalance(50123);
        await recordBalance(50141);

        const points = await todayPoints();
        expect(points).toMatchObject({ baseline: 50123, current: 50141, earned: 18 });
    });

    it('无效的总分不写记录', async () => {
        await recordBalance(0);
        await recordBalance(Number.NaN);
        await recordBalance(null);

        expect(await readDailyPoints()).toBeNull();
    });

    it('旧记录缺字段时按缺失处理，不会读出 NaN', () => {
        expect(normalizedDailyPoints(null)).toBeNull();
        expect(normalizedDailyPoints({ date: TODAY } as never)).toBeNull();
        expect(normalizedDailyPoints({ date: TODAY, baseline: 50123 } as never)).toMatchObject({
            date: TODAY,
            baseline: 50123,
            current: 50123,
        });
    });
});