// 今日积分统计。
//
// 账号总分（/dapi/me 的 response.balance）是唯一能直接读到、且真实变化的数字；
// offer 记录的 progress 一律不可信（阅读与签到两条都已实测会停在旧值）。
// 这里按本地日历日记下「当天第一次读到的总分」作为基线，之后每次读到总分就更新
// 当前值，差值就是今天账号实际增加的积分——包括手动在 App 里做的任务。
//
// 局限：基线取的是当天第一次读取的时刻，在那之前涨的分不会计入。因此弹窗里要
// 把基线时间一起写出来，避免把「自 00:00 起」误读成「到现在」。
import { getStorageItem, setStorageItem } from '@/entrypoints/hooks/useStorage';
import { StorageValues } from '@/entrypoints/enums/storageValues';
import { localDateId } from '@/entrypoints/utils/localDate';

export const DAILY_POINTS_KEY = 'dailyPoints';

export interface DailyPoints {
    // 本地日历日；换日之后旧记录自然失效。
    date: string;
    // 当天第一次读到的总分，与读到的时刻。
    baseline: number;
    baselineAt: number;
    // 最近一次读到的总分。
    current: number;
    currentAt: number;
}

function positive(value: unknown): number {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
}

export function normalizedDailyPoints(value: DailyPoints | null | undefined): DailyPoints | null {
    if (value == null || typeof value !== 'object') return null;
    const date = typeof value.date === 'string' ? value.date : '';
    const baseline = positive(value.baseline);
    const current = positive(value.current) || baseline;
    if (!date || baseline === 0) return null;
    return {
        date,
        baseline,
        baselineAt: positive(value.baselineAt),
        current,
        currentAt: positive(value.currentAt),
    };
}

export async function readDailyPoints(): Promise<DailyPoints | null> {
    return normalizedDailyPoints(await getStorageItem<DailyPoints>(DAILY_POINTS_KEY, StorageValues.LOCAL));
}

// 任何一次读到账号总分都可以调用。同日只更新当前值；换日则重设基线。
// 总分没变时不动存储，避免每次读取都写一次。
export async function recordBalance(balance: unknown): Promise<void> {
    const value = positive(balance);
    if (value === 0) return;
    const today = localDateId();
    const now = Date.now();
    const previous = await readDailyPoints();
    if (previous?.date === today) {
        if (previous.current === value) return;
        await setStorageItem(
            DAILY_POINTS_KEY,
            { ...previous, current: value, currentAt: now },
            StorageValues.LOCAL
        );
        return;
    }
    await setStorageItem(
        DAILY_POINTS_KEY,
        { date: today, baseline: value, baselineAt: now, current: value, currentAt: now },
        StorageValues.LOCAL
    );
}

// 今天到现在的净增。基线缺失（今天还没读到过总分）时返回 null。
export async function todayPoints(now: Date = new Date()): Promise<{ baseline: number; current: number; earned: number; since: number } | null> {
    const points = await readDailyPoints();
    if (!points || points.date !== localDateId(now)) return null;
    return {
        baseline: points.baseline,
        current: points.current,
        earned: Math.max(0, points.current - points.baseline),
        since: points.baselineAt,
    };
}