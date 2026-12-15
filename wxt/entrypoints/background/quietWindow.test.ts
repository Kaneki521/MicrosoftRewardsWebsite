// @vitest-environment node
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing';
import { setStorageItems } from '@/entrypoints/hooks/useStorage';
import { StorageValues } from '@/entrypoints/enums/storageValues';
import { DEBUG_LOG_KEY } from '@/entrypoints/utils/debugLog';
import {
    inQuietWindow,
    isMorningCheckAlarm,
    handleMorningCheckAlarm,
} from './dailySchedule';

const SYNC = StorageValues.SYNC;

function atLocal(hour: number, minute = 0): Date {
    const d = new Date('2026-12-13T00:00:00');
    d.setHours(hour, minute, 0, 0);
    return d;
}

describe('自动检查的静默窗口', () => {
    beforeEach(() => {
        fakeBrowser.reset();
        vi.clearAllMocks();
        vi.useFakeTimers();
        // 测试环境没有真实网络：后台收尾时读账号总分会挂住，一律让它立刻失败。
        vi.stubGlobal('fetch', () => Promise.reject(new Error('offline')));
    });

    afterEach(() => {
        vi.useRealTimers();
        vi.unstubAllGlobals();
    });

    it('开始时刻之前的整点算静默，到点起不算', () => {
        // 默认开始时刻 7 点。
        expect(inQuietWindow(atLocal(0).getTime(), 7)).toBe(true);
        expect(inQuietWindow(atLocal(3, 30).getTime(), 7)).toBe(true);
        expect(inQuietWindow(atLocal(6, 59).getTime(), 7)).toBe(true);
        expect(inQuietWindow(atLocal(7).getTime(), 7)).toBe(false);
        expect(inQuietWindow(atLocal(13).getTime(), 7)).toBe(false);
        expect(inQuietWindow(atLocal(23, 59).getTime(), 7)).toBe(false);
    });

    it('开始时刻可改：5 点时 5 点起就不算静默', () => {
        expect(inQuietWindow(atLocal(4, 59).getTime(), 5)).toBe(true);
        expect(inQuietWindow(atLocal(5).getTime(), 5)).toBe(false);
        expect(inQuietWindow(atLocal(6).getTime(), 5)).toBe(false);
    });

    it('开始时刻为 0 表示不限时段：任何时刻都不静默', () => {
        for (const hour of [0, 1, 3, 6, 12, 23]) {
            expect(inQuietWindow(atLocal(hour).getTime(), 0)).toBe(false);
        }
    });

    it('清晨报警用自己的名字，不会顶掉 6 小时周期报警', async () => {
        expect(isMorningCheckAlarm('dailyCheckMorning')).toBe(true);
        expect(isMorningCheckAlarm('dailyCheck')).toBe(false);
    });

    it('触发时自动执行已关：什么都不做，也不排后续', async () => {
        vi.setSystemTime(atLocal(7, 10));
        await setStorageItems({ autoRunEnabled: false }, SYNC);

        await handleMorningCheckAlarm({ name: 'dailyCheckMorning' });

        expect(await fakeBrowser.alarms.get('dailyCheckMorning')).toBeFalsy();
        // 没有记录任何“跑了”的事件。
        const log = ((await fakeBrowser.storage.local.get(DEBUG_LOG_KEY)) as Record<string, { ev?: string }[]>)[DEBUG_LOG_KEY] ?? [];
        expect(log.some((entry) => entry.ev === 'alarm.morning.run')).toBe(false);
    });

    it('触发时仍在静默窗口：重新排到开始时刻之后，不执行', async () => {
        vi.setSystemTime(atLocal(2, 0));
        await setStorageItems({ autoRunEnabled: true, autoStartHour: 7 }, SYNC);

        await handleMorningCheckAlarm({ name: 'dailyCheckMorning' });

        const morning = await fakeBrowser.alarms.get('dailyCheckMorning');
        expect(morning).toBeTruthy();
        const scheduled = new Date(morning!.scheduledTime!);
        // 排到当天 07:00 之后（含 0–30 分钟抖动）。
        expect(scheduled.getHours()).toBe(7);
    });

    it('开始时刻改成 5 点时，补跑也排到 5 点之后', async () => {
        vi.setSystemTime(atLocal(2, 0));
        await setStorageItems({ autoRunEnabled: true, autoStartHour: 5 }, SYNC);

        await handleMorningCheckAlarm({ name: 'dailyCheckMorning' });

        const morning = await fakeBrowser.alarms.get('dailyCheckMorning');
        expect(morning).toBeTruthy();
        expect(new Date(morning!.scheduledTime!).getHours()).toBe(5);
    });

    it('触发时已过开始时刻且开关开着：把周期报警按设置的间隔重新对时', async () => {
        vi.setSystemTime(atLocal(7, 12));
        // 不选任何任务：这一轮会被立刻拒绝，本用例只看报警状态。
        await setStorageItems({
            autoRunEnabled: true,
            autoStartHour: 7,
            autoIntervalHours: 4,
            active: false,
            autoDaily: false,
            claimPoints: false,
            autoRead: false,
            autoCheckin: false,
            autoOffers: false,
        }, SYNC);
        await fakeBrowser.alarms.create('dailyCheck', { periodInMinutes: 360 });

        // 对时发生在执行之前，所以不必等整轮跑完：不 await 整个 handler，只推进到
        // 报警被重建为止。
        void handleMorningCheckAlarm({ name: 'dailyCheckMorning' });
        await vi.advanceTimersByTimeAsync(50);

        // 一次性报警已清掉。
        expect(await fakeBrowser.alarms.get('dailyCheckMorning')).toBeFalsy();
        // 周期报警被重建，间隔取自设置（4 小时），落点从现在重新起算。
        const daily = await fakeBrowser.alarms.get('dailyCheck');
        expect(daily).toBeTruthy();
        expect(daily!.periodInMinutes).toBe(240);
        expect(daily!.scheduledTime!).toBeGreaterThanOrEqual(atLocal(7, 12).getTime());
        // 确实走了“清晨补跑”这条路径。
        const log = ((await fakeBrowser.storage.local.get(DEBUG_LOG_KEY)) as Record<string, { ev?: string }[]>)[DEBUG_LOG_KEY] ?? [];
        expect(log.some((entry) => entry.ev === 'alarm.morning.run')).toBe(true);
    });

    it('间隔设置越界时回到默认 6 小时，不会排成非法周期', async () => {
        vi.setSystemTime(atLocal(9, 0));
        await setStorageItems({
            autoRunEnabled: true,
            autoStartHour: 7,
            autoIntervalHours: 0,
            active: false,
            autoDaily: false,
            claimPoints: false,
            autoRead: false,
            autoCheckin: false,
            autoOffers: false,
        }, SYNC);

        void handleMorningCheckAlarm({ name: 'dailyCheckMorning' });
        await vi.advanceTimersByTimeAsync(50);

        const daily = await fakeBrowser.alarms.get('dailyCheck');
        expect(daily!.periodInMinutes).toBe(360);
    });
});