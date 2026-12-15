// @vitest-environment node
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing';
import { beginRun, claimNextStage } from './taskRun';
import { openRewardsPage } from './rewardsPage';

const CONFIG = { searches: 5, timeout: 60, closeTime: 5 };

describe('Rewards 页面的任务占用保护', () => {
    beforeEach(() => {
        fakeBrowser.reset();
        vi.spyOn(fakeBrowser.tabs, 'create').mockResolvedValue({ id: 900 } as never);
    });

    it('不是当前阶段的任务不能占用页面', async () => {
        const run = await beginRun(['checkin', 'offers'], CONFIG);
        await claimNextStage(run.id); // 当前阶段：checkin

        const page = await openRewardsPage(run.id, undefined, 'offers');

        expect(page).toBeNull();
        expect(fakeBrowser.tabs.create).not.toHaveBeenCalled();
    });

    it('当前阶段的任务可以开页', async () => {
        const run = await beginRun(['checkin', 'offers'], CONFIG);
        await claimNextStage(run.id);

        const page = await openRewardsPage(run.id, undefined, 'checkin');

        expect(page).toEqual({ tabId: 900, owned: true });
    });
});