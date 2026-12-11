(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import DailyPointsSummary from '@/entrypoints/components/DailyPointsSummary';
import type { DailyPointsView } from '@/entrypoints/hooks/useDailyPoints';

const VIEW: DailyPointsView = {
    isLoaded: true,
    available: true,
    baseline: 50123,
    current: 50141,
    earned: 18,
    since: new Date(2026, 11, 7, 10, 26).getTime(),
};

describe('DailyPointsSummary', () => {
    let host: HTMLDivElement;
    let root: Root;

    beforeEach(() => {
        host = document.createElement('div');
        document.body.appendChild(host);
        root = createRoot(host);
    });

    afterEach(() => {
        act(() => root.unmount());
        host.remove();
    });

    function render(points: DailyPointsView, visible: boolean): void {
        act(() => {
            root.render(<DailyPointsSummary points={points} visible={visible} />);
        });
    }

    it('轮次结束后给出今日积分与基线到当前的差值', () => {
        render(VIEW, true);

        expect(host.textContent).toContain('今日积分');
        expect(host.textContent).toContain('+18');
        expect(host.textContent).toContain('50,123 → 50,141');
        expect(host.textContent).toContain('自 10:26 首次读取');
    });

    it('轮次运行中不显示', () => {
        render(VIEW, false);
        expect(host.textContent).toBe('');
    });

    it('今天还没读到总分时说明暂无数据，不显示 0', () => {
        render({ ...VIEW, available: false, earned: 0 }, true);

        expect(host.textContent).toContain('暂无数据');
        expect(host.textContent).not.toContain('+0');
    });

    it('存储还没读完时不渲染', () => {
        render({ ...VIEW, isLoaded: false }, true);
        expect(host.textContent).toBe('');
    });
});