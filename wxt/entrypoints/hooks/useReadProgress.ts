import { useEffect, useState } from 'react';
import { storage } from '#imports';
import { getStorageItem } from '@/entrypoints/hooks/useStorage';
import { StorageValues } from '@/entrypoints/enums/storageValues';
import { READ_PROGRESS_KEY, type ReadRunProgress } from '@/entrypoints/utils/readTask';

export interface ReadProgressView {
    isLoaded: boolean;
    // 这条记录属于哪一轮。记录是全局的，结果行要靠它对上自己那一轮的次数。
    runId: number | null;
    isReading: boolean;
    // 本轮已确认的提交次数（不是积分）。上限是单轮提交次数，不是积分目标。
    submitted: number;
    target: number;
    // 本周期的积分目标（服务器报的 max，通常 30）与本轮实际到账积分。
    max: number;
    credited: number;
    // 最近一次提交后的账号总分，0 表示还没读到。
    balance: number;
}

const INITIAL: ReadProgressView = {
    isLoaded: false,
    runId: null,
    isReading: false,
    submitted: 0,
    target: 0,
    max: 0,
    credited: 0,
    balance: 0,
};

function toView(progress: ReadRunProgress | null): ReadProgressView {
    if (!progress) return { ...INITIAL, isLoaded: true };
    return {
        isLoaded: true,
        runId: Number.isFinite(Number(progress.runId)) ? Number(progress.runId) : null,
        isReading: Boolean(progress.isReading),
        // 只数提交次数：把积分混进来会让进度条把 3 分显示成 3 次提交。
        submitted: Math.max(0, Number(progress.submitted) || 0),
        target: Math.max(0, Number(progress.target) || 0),
        max: Math.max(0, Number(progress.max) || 0),
        credited: Math.max(0, Number(progress.credited) || 0),
        balance: Math.max(0, Number(progress.balance) || 0),
    };
}

// Live view of the reading half. The background writes the record; the popup
// only reads it, so a closed popup never holds a round's progress hostage.
export function useReadProgress(): ReadProgressView {
    const [view, setView] = useState<ReadProgressView>(INITIAL);

    useEffect(() => {
        let mounted = true;

        void getStorageItem<ReadRunProgress>(READ_PROGRESS_KEY, StorageValues.LOCAL).then(
            (progress) => {
                if (mounted) setView(toView(progress));
            },
            () => {
                if (mounted) setView((previous) => ({ ...previous, isLoaded: true }));
            }
        );

        const unwatch = storage.watch<ReadRunProgress>(`local:${READ_PROGRESS_KEY}`, (progress) => {
            setView(toView(progress));
        });

        return () => {
            mounted = false;
            unwatch();
        };
    }, []);

    return view;
}
