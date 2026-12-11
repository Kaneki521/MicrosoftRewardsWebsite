import { useEffect, useState } from 'react';
import { storage } from '#imports';
import { getStorageItem } from '@/entrypoints/hooks/useStorage';
import { StorageValues } from '@/entrypoints/enums/storageValues';
import { DAILY_POINTS_KEY, normalizedDailyPoints, type DailyPoints } from '@/entrypoints/background/dailyPoints';
import { localDateId } from '@/entrypoints/utils/localDate';

export interface DailyPointsView {
    isLoaded: boolean;
    // 今天是否已经有基线（今天读到过账号总分）。
    available: boolean;
    baseline: number;
    current: number;
    earned: number;
    // 基线的读取时刻，用来把「到今天为止」说清楚。
    since: number;
}

const INITIAL: DailyPointsView = { isLoaded: false, available: false, baseline: 0, current: 0, earned: 0, since: 0 };

function toView(points: DailyPoints | null): DailyPointsView {
    if (!points || points.date !== localDateId()) return { ...INITIAL, isLoaded: true };
    return {
        isLoaded: true,
        available: true,
        baseline: points.baseline,
        current: points.current,
        earned: Math.max(0, points.current - points.baseline),
        since: points.baselineAt,
    };
}

// Live view of today's balance-based points. The background writes the record
// after every /dapi/me read and once a round ends; the popup only reads it.
export function useDailyPoints(): DailyPointsView {
    const [view, setView] = useState<DailyPointsView>(INITIAL);

    useEffect(() => {
        let mounted = true;

        void getStorageItem<DailyPoints>(DAILY_POINTS_KEY, StorageValues.LOCAL).then(
            (points) => {
                if (mounted) setView(toView(normalizedDailyPoints(points)));
            },
            () => {
                if (mounted) setView((previous) => ({ ...previous, isLoaded: true }));
            }
        );

        const unwatch = storage.watch<DailyPoints>(`local:${DAILY_POINTS_KEY}`, (points) => {
            setView(toView(normalizedDailyPoints(points)));
        });

        return () => {
            mounted = false;
            unwatch();
        };
    }, []);

    return view;
}