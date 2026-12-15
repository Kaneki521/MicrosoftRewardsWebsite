// @vitest-environment node
// Background scheduling needs no DOM; node avoids the esbuild/jsdom clash that
// WXT's `#imports` transform triggers (same reason as searchRunner.test.ts).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing';
import {
  handleDailyCheckAlarm,
  handleInstallOrUpdate,
  handleStartup,
  runRewards,
  scheduleDailyCheckAlarm,
  stopRewards,
} from './dailySchedule';
import { openDailyRewards } from './dailyRewards';
import { finishSearch } from './searchRunner';
import { beginRun, requestStop } from './taskRun';
import { getStorageItem, setStorageItem, setStorageItems } from '@/entrypoints/hooks/useStorage';
import { StorageValues } from '@/entrypoints/enums/storageValues';
import { localDateId } from '@/entrypoints/utils/localDate';
import { READ_PROGRESS_KEY, readAlarmName, type ReadRunProgress } from '@/entrypoints/utils/readTask';
import { ATTEMPTS_KEY, MIGRATION_KEY, PROGRESS_KEY, RESULTS_KEY, RUN_KEY, type RunProgress, type TaskAttempts, type TaskResults, type TaskRunState } from '@/entrypoints/utils/runState';

// 页面复核在测试里读不到卡片：默认走“页面不可用”的降级路径，行为与原逻辑一致。
// 需要页面判据的用例会单独改这里的返回值。
vi.mock('./rewardsPage', () => ({
    openRewardsPage: vi.fn(async () => null),
    closeRewardsPage: vi.fn(async () => {}),
    probeCards: vi.fn(async () => null),
}));

const DASHBOARD_URL = 'https://rewards.bing.com/dashboard';

// Several browser events the production code listens on are unimplemented stubs
// in fake-browser: calling addListener throws. This replaces one of them with a
// list the test can fire, and restores it afterwards is unnecessary because
// fakeBrowser.reset() runs before every test.
function captureListeners(target: object, method: string): Array<(...args: unknown[]) => void> {
  const listeners: Array<(...args: unknown[]) => void> = [];
  vi.spyOn(target as Record<string, (...args: unknown[]) => unknown>, method).mockImplementation((listener: unknown) => {
    listeners.push(listener as (...args: unknown[]) => void);
  });
  return listeners;
}

function trackCreatedTabs(): string[] {
  const urls: string[] = [];
  vi.spyOn(fakeBrowser.tabs, 'create').mockImplementation(async (info: any) => {
    urls.push(String(info.url));
    return { id: urls.length } as any;
  });
  return urls;
}

// The daily-set run is deliberately fire-and-forget, so it is still mid-flight
// when runRewards resolves; let its pending work settle before asserting on tabs.
// One timer turn is not enough: finish() closes the tab and only then writes the
// result, and each of those is its own microtask.
async function flushPendingWork(): Promise<void> {
  await vi.advanceTimersByTimeAsync(0);
  await vi.advanceTimersByTimeAsync(0);
}

async function seed(values: Record<string, unknown>): Promise<void> {
  await setStorageItems(
    // autoRunDelay 0: these tests drive the automatic paths themselves and must
    // not wait out the cold-start buffer that exists for a real browser launch.
    { active: true, autoDaily: true, autoRunEnabled: true, autoRunDelay: 0, searches: 5, timeout: 60, closeTime: 5, ...values },
    StorageValues.SYNC
  );
}

describe('runRewards', () => {
  beforeEach(() => {
    fakeBrowser.reset();
    vi.restoreAllMocks();
    // The daily-set flow arms long safety timers that nothing in these tests
    // waits on; fake timers keep them from holding the run open.
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  // Regression: runRewards used to `await openDailyRewards()`, whose load promise
  // only resolved on the dashboard tab reporting "complete". A dashboard closed by
  // the user, removed by our own safety timer, or lost to a torn-down MV3 service
  // worker left that promise pending forever, so startSearches was never reached
  // and not a single search ran all day.
  it('starts the searches after the dashboard times out instead of running them together', async () => {
    const urls = trackCreatedTabs();
    await seed({});

    await runRewards();
    await flushPendingWork();

    // 顺序执行：每日活动还没收尾时，搜索尚未启动。
    expect(urls).toContain(DASHBOARD_URL);
    expect(urls.some((url) => url.startsWith('https://www.bing.com/search?q='))).toBe(false);

    // 看板超时收尾后，队列推进到搜索。
    await vi.advanceTimersByTimeAsync(90_000);
    await flushPendingWork();
    expect(urls.some((url) => url.startsWith('https://www.bing.com/search?q='))).toBe(true);
    expect((await getStorageItem<RunProgress>(PROGRESS_KEY, StorageValues.LOCAL))?.isSearching).toBe(true);
  });

  // Regression: startSearches was awaited with no catch, so a failing tab open
  // left the search result `running` and the run record blocking every later
  // start. The dashboard half must survive it.
  it('settles the search task as failed when starting searches throws', async () => {
    vi.spyOn(fakeBrowser.tabs, 'create').mockImplementation(async (info: any) => {
      if (String(info.url).startsWith('https://www.bing.com/search?q=')) throw new Error('tab creation failed');
      return { id: 1 } as any;
    });
    await seed({ autoDaily: false });

    await expect(runRewards()).resolves.toEqual({ accepted: true });
    await flushPendingWork();

    const results = await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL);
    expect(results?.search?.status).toBe('failed');
    expect(await getStorageItem<TaskRunState>(RUN_KEY, StorageValues.LOCAL)).toBeNull();
  });

  // Regression: the attempt writes came after beginRun with nothing around
  // them. One rejecting write let runRewards itself reject, so the message
  // handler answered a generic refusal while the run record and its `running`
  // results stayed behind, blocking every later start.
  it('settles the armed round and refuses when recording an attempt fails', async () => {
    await seed({});
    const set = fakeBrowser.storage.local.set.bind(fakeBrowser.storage.local);
    vi.spyOn(fakeBrowser.storage.local, 'set').mockImplementation(async (items) => {
      if (Object.keys(items ?? {}).some((key) => key.includes('taskAttempts'))) {
        throw new Error('attempts write failed');
      }
      await set(items);
    });

    await expect(runRewards()).resolves.toEqual({ accepted: false, reason: '任务启动失败，请重试' });

    const results = await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL);
    expect(results).toMatchObject({
      search: { status: 'failed' },
      daily: { status: 'failed' },
    });
    // Regression: beginRun arms the search flag together with the round, so a
    // start refused over its attempt write left `isSearching` on and the popup
    // claiming a search was in flight until the next round overwrote it.
    expect((await getStorageItem<RunProgress>(PROGRESS_KEY, StorageValues.LOCAL))?.isSearching).toBe(false);
    expect(await getStorageItem<TaskRunState>(RUN_KEY, StorageValues.LOCAL)).toBeNull();
  });

  // Regression: the refusal cleanup ran as one chain, so a settling write that
  // itself failed kept the flag reset and endRun from running, and the armed
  // record then blocked every later start. Each step now runs on its own.
  it('still ends the armed round when the refusal cleanup itself fails', async () => {
    await seed({});
    const set = fakeBrowser.storage.local.set.bind(fakeBrowser.storage.local);
    vi.spyOn(fakeBrowser.storage.local, 'set').mockImplementation(async (items) => {
      const keys = Object.keys(items ?? {});
      // beginRun batches the results in with the run's other keys. The attempt
      // write now carries taskAttemptRuns too, so match it by name; the
      // settling write is still alone under taskResults.
      const attemptWrite = keys.some((key) => key.includes('taskAttempts'));
      const loneResults = keys.length === 1 && keys[0].includes('taskResults');
      if (attemptWrite || loneResults) throw new Error('write failed');
      await set(items);
    });

    await expect(runRewards()).resolves.toEqual({ accepted: false, reason: '任务启动失败，请重试' });

    expect((await getStorageItem<RunProgress>(PROGRESS_KEY, StorageValues.LOCAL))?.isSearching).toBe(false);
    expect(await getStorageItem<TaskRunState>(RUN_KEY, StorageValues.LOCAL)).toBeNull();
  });

  it('runs the check-in task alone when it is the only one selected', async () => {
    await seed({ active: false, autoDaily: false, claimPoints: false, autoRead: false, autoCheckin: true });

    const receipt = await runRewards();
    await flushPendingWork();

    expect(receipt).toEqual({ accepted: true });
    // 测试里没有存储授权，签到会立刻以“未授权”结束——只关心它确实被这一轮安排了。
    const results = await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL);
    expect(results?.checkin?.reason).toContain('未授权');
  });

  it('opens no dashboard when "Daily set" is off, but still searches', async () => {
    const urls = trackCreatedTabs();
    await seed({ autoDaily: false });

    await runRewards();
    await flushPendingWork();

    expect(urls).not.toContain(DASHBOARD_URL);
    expect(urls.some((url) => url.startsWith('https://www.bing.com/search?q='))).toBe(true);
  });

  it('runs no searches when "Daily searches" is off, but still opens the dashboard', async () => {
    const urls = trackCreatedTabs();
    await seed({ active: false });

    await runRewards();
    await flushPendingWork();

    expect(urls).toEqual([DASHBOARD_URL]);
    expect((await getStorageItem<RunProgress>(PROGRESS_KEY, StorageValues.LOCAL))?.isSearching).not.toBe(true);
  });

  // "Claim points" is the second job on the same dashboard tab, so it has to be
  // able to open that tab on its own — a user who only wants their points
  // claimed should not have to enable the daily set to get it.
  it('opens the dashboard for "Claim points" alone', async () => {
    const urls = trackCreatedTabs();
    await seed({ active: false, autoDaily: false, claimPoints: true });

    await runRewards();
    await flushPendingWork();

    expect(urls).toEqual([DASHBOARD_URL]);
  });

  // One tab covers both jobs: two would fight over the foreground, and the SPA
  // only renders while visible.
  it('opens a single dashboard when both dashboard jobs are on', async () => {
    const urls = trackCreatedTabs();
    await seed({ active: false, autoDaily: true, claimPoints: true });

    await runRewards();
    await flushPendingWork();

    expect(urls).toEqual([DASHBOARD_URL]);
  });

  it('still runs the selected tasks when auto-run is off', async () => {
    const urls = trackCreatedTabs();
    await seed({ autoRunEnabled: false });

    await runRewards({ manual: true });
    await flushPendingWork();
    expect(urls).toContain(DASHBOARD_URL);

    // 看板结束后搜索才会启动。
    await vi.advanceTimersByTimeAsync(90_000);
    await flushPendingWork();
    expect(urls.some((url) => url.startsWith('https://www.bing.com/search?q='))).toBe(true);
  });

  it('一轮选多个任务时只启动顺序里的第一项，不会同时开页', async () => {
    const urls = trackCreatedTabs();
    await seed({ autoDaily: true, autoOffers: true, autoRead: true, active: true, autoCheckin: false });

    await runRewards({ manual: true });
    await flushPendingWork();

    // 顺序固定为 offers 在 daily/search/read 之前；此时只应有它自己的 /earn 页。
    expect(urls).toEqual(['https://rewards.bing.com/earn']);
    const run = await getStorageItem<TaskRunState>(RUN_KEY, StorageValues.LOCAL);
    expect(run?.activeKinds).toEqual(['offers']);
    await stopRewards();
  });

  it('搜索收尾后才推进到阅读阶段，并按冻结的等待秒数排期', async () => {
    await seed({ autoDaily: false, autoRead: true, autoOffers: false, autoCheckin: false, readDelay: 20 });
    await runRewards();
    await flushPendingWork();

    const run = await getStorageItem<TaskRunState>(RUN_KEY, StorageValues.LOCAL);
    expect(run).toMatchObject({ search: true, read: true });
    expect(run?.activeKinds).toEqual(['search']);

    await finishSearch(run!.id, { status: 'completed' });
    await flushPendingWork();

    expect(await fakeBrowser.alarms.get(`readStart:${run!.id}`)).toBeDefined();
    const after = await getStorageItem<TaskRunState>(RUN_KEY, StorageValues.LOCAL);
    expect(after?.activeKinds).toEqual(['read']);
    await stopRewards();
  });

  it('keeps a finished search when the dashboard fails on its own', async () => {    vi.spyOn(fakeBrowser.tabs, 'create').mockImplementation(async (info: any) => {
      if (String(info.url) === DASHBOARD_URL) throw new Error('dashboard unavailable');
      return { id: 1 } as any;
    });
    await seed({ autoDaily: true, claimPoints: false });

    await runRewards({ manual: true });
    await flushPendingWork();

    const results = await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL);
    expect(results?.search?.status).toBe('running');
    expect(results?.daily?.status).toBe('failed');
    expect((await getStorageItem<RunProgress>(PROGRESS_KEY, StorageValues.LOCAL))?.isSearching).toBe(true);
  });

  it('opens nothing when every toggle is off', async () => {
    const urls = trackCreatedTabs();
    await seed({ active: false, autoDaily: false, claimPoints: false });

    await runRewards();
    await flushPendingWork();

    expect(urls).toEqual([]);
  });

  // Regression: a refused command used to return silently, so a retry of a task
  // that had been switched off did nothing with no explanation — and a start
  // that overlapped another round was dropped the same way.
  it('refuses a retry whose task is switched off, without re-enabling it', async () => {
    const urls = trackCreatedTabs();
    await seed({ autoDaily: false, claimPoints: false });

    await expect(runRewards({ manual: true, only: ['daily'] })).resolves.toEqual({
      accepted: false,
      reason: '该任务已关闭，请在设置中开启',
    });
    await flushPendingWork();

    expect(urls).toEqual([]);
    expect(await getStorageItem<boolean>('autoDaily', StorageValues.SYNC)).toBe(false);
  });

  it('refuses a start while another round is still running', async () => {
    trackCreatedTabs();
    await seed({ active: false, autoDaily: false, claimPoints: true });
    await beginRun(['claim'], { searches: 5, timeout: 60, closeTime: 5 });

    await expect(runRewards({ manual: true, only: ['claim'] })).resolves.toEqual({
      accepted: false,
      reason: '已有任务运行中',
    });
  });

  it('refuses a start when the settings cannot be read', async () => {
    const urls = trackCreatedTabs();
    await seed({});
    vi.spyOn(fakeBrowser.storage.sync, 'get').mockRejectedValue(new Error('sync storage unavailable'));

    await expect(runRewards({ manual: true })).resolves.toEqual({
      accepted: false,
      reason: '设置读取失败，请重试',
    });
    await flushPendingWork();

    expect(urls).toEqual([]);
  });

  it('refuses a stop when nothing is running', async () => {
    await expect(stopRewards()).resolves.toEqual({
      accepted: false,
      reason: '当前没有运行中的任务',
    });
  });

  // A cold start can wake this worker before any window exists, and opening a tab
  // then fails with "No current window". That is the environment, not the task:
  // the attempt recorded before the tab opened has to be taken back, or the
  // six-hour check skips the rest of the day and nothing runs until tomorrow.
  it('takes back today\'s attempt when the browser has no window yet', async () => {
    vi.spyOn(fakeBrowser.windows, 'getAll').mockResolvedValue([]);
    vi.spyOn(fakeBrowser.tabs, 'create').mockRejectedValue(new Error('No current window'));
    await seed({ active: true, autoDaily: false, claimPoints: false });

    await expect(runRewards()).resolves.toEqual({ accepted: true });
    await flushPendingWork();

    const attempts = (await getStorageItem<TaskAttempts>(ATTEMPTS_KEY, StorageValues.LOCAL)) ?? {};
    expect(attempts.search).toBeUndefined();
    const results = await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL);
    expect(results?.search?.status).toBe('failed');
    expect(results?.search?.reason).toBe('浏览器还没有可用窗口');
    // The round is closed again, so the next automatic check is not turned away
    // with "已有任务运行中".
    expect(await getStorageItem<TaskRunState>(RUN_KEY, StorageValues.LOCAL)).toBeFalsy();
  });
});

describe('handleStartup', () => {
  beforeEach(() => {
    fakeBrowser.reset();
    vi.restoreAllMocks();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  // The automatic daily run is the path users actually hit, so the "Daily set"
  // toggle has to be honoured there too, not just on the popup's button.
  it('opens no dashboard on the automatic daily run when "Daily set" is off', async () => {
    const urls = trackCreatedTabs();
    await seed({ active: true, autoDaily: false });

    await handleStartup();
    await flushPendingWork();

    expect(urls).not.toContain(DASHBOARD_URL);
    expect(urls.some((url) => url.startsWith('https://www.bing.com/search?q='))).toBe(true);
  });

  it('opens the dashboard on the automatic daily run when "Daily set" is on', async () => {
    const urls = trackCreatedTabs();
    await seed({ active: false, autoDaily: true });

    await handleStartup();
    await flushPendingWork();

    expect(urls).toEqual([DASHBOARD_URL]);
  });

  it('drops a tab registry left over from the previous session', async () => {
    // Both toggles off, so no run starts and re-registers tabs of its own.
    await seed({ active: false, autoDaily: false });
    await setStorageItems({ trackedTabs: { 7: 1 } }, StorageValues.LOCAL);

    await handleStartup();

    expect(await getStorageItem('trackedTabs', StorageValues.LOCAL)).toEqual({});
  });

  // The once-per-day gate used to only get re-checked on the next browser
  // restart; arming this alarm on startup is what lets it fire again on its own.
  it('arms the daily-check alarm when a daily feature is enabled', async () => {
    trackCreatedTabs();
    await seed({});

    await handleStartup();

    expect(await fakeBrowser.alarms.get('dailyCheck')).toBeDefined();
  });

  it('does not arm the daily-check alarm when auto-run is on but no task is selected', async () => {
    trackCreatedTabs();
    await seed({ active: false, autoDaily: false, claimPoints: false, autoRunEnabled: true });

    await handleStartup();

    expect(await fakeBrowser.alarms.get('dailyCheck')).toBeUndefined();
  });

  it('closes a run left over from before the restart, then starts a new one', async () => {
    const urls = trackCreatedTabs();
    await seed({ active: true, autoDaily: false, claimPoints: false });
    await setStorageItems({
      taskRun: { id: 5, phase: 'running', search: true, daily: false, claim: false },
      taskResults: { search: { status: 'running' } },
      taskProgress: { opened: 2, total: 5, isSearching: true },
    }, StorageValues.LOCAL);

    await handleStartup();
    await flushPendingWork();

    expect(urls.some((url) => url.startsWith('https://www.bing.com/search?q='))).toBe(true);
    const run = await getStorageItem<TaskRunState>(RUN_KEY, StorageValues.LOCAL);
    expect(run?.id).not.toBe(5);
    const results = await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL);
    expect(results?.search?.status).toBe('running');
  });

  // Regression: the daily alarm can win the launch race and start a round
  // while handleStartup is still awaiting. That round is this session's, not a
  // leftover, and must not be abandoned or stopped.
  it('leaves a round started during this startup alone', async () => {
    trackCreatedTabs();
    await seed({});
    const run = await beginRun(['search'], { searches: 5, timeout: 60, closeTime: 5 });

    await handleStartup();
    await flushPendingWork();

    expect((await getStorageItem<TaskRunState>(RUN_KEY, StorageValues.LOCAL))?.id).toBe(run.id);
    expect((await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL))?.search?.status).toBe('running');
  });

  it('does not start a round on startup when auto-run is off', async () => {
    const urls = trackCreatedTabs();
    await seed({ autoRunEnabled: false });

    await handleStartup();
    await flushPendingWork();

    expect(urls).toEqual([]);
  });
});

describe('handleInstallOrUpdate', () => {
  beforeEach(() => {
    fakeBrowser.reset();
    vi.restoreAllMocks();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  // "Open first result" navigates the search tab off the Bing results page, which
  // risks the search not being credited, so a fresh install must start with it off.
  it('seeds a new install with "open first result" disabled', async () => {
    const urls = trackCreatedTabs();

    await handleInstallOrUpdate({ reason: 'install' });
    await vi.runAllTimersAsync();

    expect(urls).toEqual([]);

    expect(await getStorageItem<boolean>('openFirstResult', StorageValues.SYNC)).toBe(false);
  });

  // Claiming clicks through a real transaction on the account, so it is opt-in:
  // a fresh install must not start out pressing it.
  it('seeds a new install with "claim points" disabled', async () => {
    await handleInstallOrUpdate({ reason: 'install' });

    expect(await getStorageItem<boolean>('claimPoints', StorageValues.SYNC)).toBe(false);
  });

  it('seeds a new install with auto-run on, and does not write the old sync run keys', async () => {
    await handleInstallOrUpdate({ reason: 'install' });

    expect(await getStorageItem<boolean>('autoRunEnabled', StorageValues.SYNC)).toBe(true);
    expect(await getStorageItem('isSearching', StorageValues.SYNC)).toBeNull();
    expect(await getStorageItem('currentSearch', StorageValues.SYNC)).toBeNull();
    expect(await getStorageItem<number>(MIGRATION_KEY, StorageValues.LOCAL)).toBe(1);
  });
});

describe('scheduleDailyCheckAlarm', () => {
  beforeEach(() => {
    fakeBrowser.reset();
    vi.restoreAllMocks();
  });

  it('arms the alarm while a daily feature is enabled', async () => {
    await seed({});

    await scheduleDailyCheckAlarm();

    expect(await fakeBrowser.alarms.get('dailyCheck')).toBeDefined();
  });

  // Regression: every worker wake-up called alarms.create, which replaces the
  // pending alarm and restarts its six-hour period. A wake an hour later must
  // leave the schedule that was already armed exactly where it was.
  it('leaves an existing alarm on its original schedule', async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(new Date('2026-08-21T10:00:00Z'));
      await seed({});
      await scheduleDailyCheckAlarm();
      const armed = await fakeBrowser.alarms.get('dailyCheck');

      vi.setSystemTime(new Date('2026-08-21T11:00:00Z'));
      await scheduleDailyCheckAlarm();

      expect(await fakeBrowser.alarms.get('dailyCheck')).toEqual(armed);
    } finally {
      vi.useRealTimers();
    }
  });

  it('recreates the alarm when it has gone missing', async () => {
    await seed({});
    await fakeBrowser.alarms.clear('dailyCheck');

    await scheduleDailyCheckAlarm();

    expect(await fakeBrowser.alarms.get('dailyCheck')).toBeDefined();
  });

  // "Claim points" alone (no daily set, no daily searches) still needs the
  // once-per-day gate to run, so it has to arm the alarm on its own too.
  it('arms the alarm when only "Claim points" is enabled', async () => {
    await seed({ active: false, autoDaily: false, claimPoints: true });

    await scheduleDailyCheckAlarm();

    expect(await fakeBrowser.alarms.get('dailyCheck')).toBeDefined();
  });

  // Regression: an alarm left armed from before the user disabled every daily
  // feature would keep waking the worker every few hours for nothing.
  it('clears an existing alarm once every daily feature is off', async () => {
    await seed({ active: false, autoDaily: false, claimPoints: false });
    fakeBrowser.alarms.create('dailyCheck', { periodInMinutes: 360 });

    await scheduleDailyCheckAlarm();

    expect(await fakeBrowser.alarms.get('dailyCheck')).toBeUndefined();
  });

  it('clears an existing alarm when auto-run is turned off', async () => {
    await seed({ autoRunEnabled: false });
    fakeBrowser.alarms.create('dailyCheck', { periodInMinutes: 360 });

    await scheduleDailyCheckAlarm();

    expect(await fakeBrowser.alarms.get('dailyCheck')).toBeUndefined();
  });

  it('stamps the schedule after clearing it, then again after arming it', async () => {
    await seed({ autoRunEnabled: false });
    fakeBrowser.alarms.create('dailyCheck', { periodInMinutes: 360 });

    await scheduleDailyCheckAlarm();

    expect(await fakeBrowser.alarms.get('dailyCheck')).toBeUndefined();
    const clearedAt = await getStorageItem<number>('dailyCheckScheduledAt', StorageValues.LOCAL);
    expect(clearedAt).toEqual(expect.any(Number));

    await setStorageItem('autoRunEnabled', true, StorageValues.SYNC);
    await new Promise((resolve) => setTimeout(resolve, 5));
    await scheduleDailyCheckAlarm();

    expect(await fakeBrowser.alarms.get('dailyCheck')).toBeDefined();
    const armedAt = await getStorageItem<number>('dailyCheckScheduledAt', StorageValues.LOCAL);
    expect(armedAt).toEqual(expect.any(Number));
    expect(armedAt).toBeGreaterThan(clearedAt ?? 0);
  });

  it('does not stamp the schedule until alarm creation settles', async () => {
    await seed({});
    let releaseCreate: () => void = () => undefined;
    const pending = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    const original = fakeBrowser.alarms.create.bind(fakeBrowser.alarms);
    vi.spyOn(fakeBrowser.alarms, 'create').mockImplementation((...args: Parameters<typeof fakeBrowser.alarms.create>) =>
      pending.then(() => original(...args))
    );

    const scheduling = scheduleDailyCheckAlarm();
    await Promise.resolve();
    await Promise.resolve();

    expect(await getStorageItem('dailyCheckScheduledAt', StorageValues.LOCAL)).toBeNull();

    releaseCreate();
    await scheduling;

    expect(await fakeBrowser.alarms.get('dailyCheck')).toBeDefined();
    expect(await getStorageItem<number>('dailyCheckScheduledAt', StorageValues.LOCAL)).toEqual(expect.any(Number));
  });

  it('does not stamp the schedule when alarm creation fails', async () => {
    await seed({});
    vi.spyOn(fakeBrowser.alarms, 'create').mockRejectedValueOnce(new Error('alarms unavailable'));

    await expect(scheduleDailyCheckAlarm()).rejects.toThrow('alarms unavailable');

    expect(await getStorageItem('dailyCheckScheduledAt', StorageValues.LOCAL)).toBeNull();
  });
});

describe('handleDailyCheckAlarm', () => {
  beforeEach(() => {
    fakeBrowser.reset();
    vi.restoreAllMocks();
    vi.useFakeTimers();
  });
  afterEach(() => vi.useRealTimers());

  it('ignores alarms it does not own', async () => {
    const urls = trackCreatedTabs();
    await seed({ lastOpened: 'not a real date' });

    await handleDailyCheckAlarm({ name: 'someOtherAlarm' });
    await flushPendingWork();

    expect(urls).toEqual([]);
  });

  // The buffer exists for a real browser launch: the worker can wake before any
  // window, tab or content script is ready. It must be honoured on the automatic
  // path, and a setting of 0 must not delay it at all.
  it('waits the configured delay before opening any tab', async () => {
    const urls = trackCreatedTabs();
    await seed({ autoRunDelay: 5 });

    const running = handleDailyCheckAlarm({ name: 'dailyCheck' });
    await vi.advanceTimersByTimeAsync(4999);
    expect(urls).toEqual([]);

    await vi.advanceTimersByTimeAsync(1);
    await running;
    await flushPendingWork();

    expect(urls).toContain(DASHBOARD_URL);
  });

  // This is the case a browser session that spans midnight without a restart
  // used to miss entirely: nothing but a restart ever re-ran checkLastOpened.
  it('runs the daily tasks when nothing has been attempted on this local day', async () => {
    const urls = trackCreatedTabs();
    await seed({});

    await handleDailyCheckAlarm({ name: 'dailyCheck' });
    await flushPendingWork();

    expect(urls).toContain(DASHBOARD_URL);
    const attempts = await getStorageItem<TaskAttempts>(ATTEMPTS_KEY, StorageValues.LOCAL);
    expect(attempts?.search).toBe(localDateId());
    expect(attempts?.daily).toBe(localDateId());
  });

  it('does not run a task again the same local day, whatever its result was', async () => {
    const urls = trackCreatedTabs();
    await seed({});
    const today = localDateId();
    await setStorageItem(ATTEMPTS_KEY, { search: today, daily: today }, StorageValues.LOCAL);

    await handleDailyCheckAlarm({ name: 'dailyCheck' });
    await flushPendingWork();

    expect(urls).toEqual([]);
  });

  it('lets a manual start run a task that was already attempted today', async () => {
    const urls = trackCreatedTabs();
    await seed({ autoDaily: false, claimPoints: false });
    await setStorageItem(ATTEMPTS_KEY, { search: localDateId() }, StorageValues.LOCAL);

    await runRewards({ manual: true });
    await flushPendingWork();

    expect(urls.some((url) => url.startsWith('https://www.bing.com/search?q='))).toBe(true);
  });

  it('retries only the task that was asked for', async () => {
    const urls = trackCreatedTabs();
    await seed({ active: true, autoDaily: true, claimPoints: false });

    await runRewards({ manual: true, only: ['daily'] });
    await flushPendingWork();

    expect(urls).toEqual([DASHBOARD_URL]);
    const results = await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL);
    expect(results?.daily?.status).toBe('running');
    expect(results?.search).toBeUndefined();
  });

  it('ends a dashboard that never reports, and keeps the reason', async () => {
    vi.spyOn(fakeBrowser.tabs, 'create').mockResolvedValue({ id: 7 } as any);
    vi.spyOn(fakeBrowser.tabs, 'query').mockResolvedValue([]);
    vi.spyOn(fakeBrowser.tabs, 'sendMessage').mockResolvedValue(undefined);
    const run = await beginRun(['daily'], { searches: 5, timeout: 60, closeTime: 5 });

    const pending = openDailyRewards(run.id, { doDailySet: true, doClaim: false });
    await vi.advanceTimersByTimeAsync(90000);
    await pending;
    await flushPendingWork();

    expect(await getStorageItem<TaskRunState>(RUN_KEY, StorageValues.LOCAL)).toBeNull();
    const results = await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL);
    expect(results?.daily?.status).toBe('unconfirmed');
    expect(results?.daily?.reason).toBeTruthy();
  });

  it('ends the round when the dashboard is closed before it loads', async () => {
    // fake-browser's tabs.onRemoved.addListener throws, so it is replaced before
    // the run registers. The replacement is what the production code calls.
    const removed = captureListeners(fakeBrowser.tabs.onRemoved, 'addListener');
    vi.spyOn(fakeBrowser.tabs, 'create').mockResolvedValue({ id: 7 } as any);
    vi.spyOn(fakeBrowser.tabs, 'query').mockResolvedValue([]);
    vi.spyOn(fakeBrowser.tabs.onRemoved, 'removeListener').mockImplementation(() => {});
    const run = await beginRun(['daily'], { searches: 5, timeout: 60, closeTime: 5 });

    const pending = openDailyRewards(run.id, { doDailySet: true, doClaim: false });
    await vi.advanceTimersByTimeAsync(0);
    removed.forEach((listener) => listener(7));
    await vi.advanceTimersByTimeAsync(0);
    await pending;
    await flushPendingWork();

    expect(await getStorageItem<TaskRunState>(RUN_KEY, StorageValues.LOCAL)).toBeNull();
    expect((await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL))?.daily?.status).toBe('unconfirmed');
  });

  it('ends the round when the dashboard never finishes loading', async () => {
    vi.spyOn(fakeBrowser.tabs, 'create').mockResolvedValue({ id: 7 } as any);
    vi.spyOn(fakeBrowser.tabs, 'query').mockResolvedValue([]);
    const run = await beginRun(['claim'], { searches: 5, timeout: 60, closeTime: 5 });

    const pending = openDailyRewards(run.id, { doDailySet: false, doClaim: true });
    await vi.advanceTimersByTimeAsync(30000);
    await pending;
    await flushPendingWork();

    expect(await getStorageItem<TaskRunState>(RUN_KEY, StorageValues.LOCAL)).toBeNull();
    expect((await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL))?.claim?.status).toBe('unconfirmed');
  });

  it('ignores a dashboard result that names a different round', async () => {
    // fake-browser's runtime.onMessage.addListener throws. The spy collects the
    // listener the run registers and delivers messages with a sender, which is
    // what the run-id and tab-id check reads.
    const messages = captureListeners(fakeBrowser.runtime.onMessage, 'addListener');
    vi.spyOn(fakeBrowser.runtime.onMessage, 'removeListener').mockImplementation(() => {});
    vi.spyOn(fakeBrowser.tabs, 'create').mockResolvedValue({ id: 7 } as any);
    vi.spyOn(fakeBrowser.tabs, 'query').mockResolvedValue([]);
    vi.spyOn(fakeBrowser.tabs, 'sendMessage').mockResolvedValue(undefined);
    const run = await beginRun(['claim'], { searches: 5, timeout: 60, closeTime: 5 });

    const pending = openDailyRewards(run.id, { doDailySet: false, doClaim: true });
    await vi.advanceTimersByTimeAsync(300);
    messages.forEach((listener) => listener(
      { action: 'dashboardDone', runId: run.id + 1, claim: { status: 'completed' } },
      { tab: { id: 7 } }
    ));
    await vi.advanceTimersByTimeAsync(0);

    const results = await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL);
    expect(results?.claim?.status).toBe('running');

    messages.forEach((listener) => listener(
      { action: 'dashboardDone', runId: run.id, claim: { status: 'unconfirmed', reason: '已点击，未出现完成状态' } },
      { tab: { id: 7 } }
    ));
    messages.forEach((listener) => listener(
      { action: 'dashboardDone', runId: run.id, claim: { status: 'completed' } },
      { tab: { id: 7 } }
    ));
    await vi.advanceTimersByTimeAsync(0);
    await pending;
    await flushPendingWork();

    const settled = await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL);
    expect(settled?.claim).toEqual(expect.objectContaining({ status: 'unconfirmed', reason: '已点击，未出现完成状态' }));
  });

  // Regression: stop settled every task kind, and a missing result counted as
  // unresolved. A search-only stop therefore wrote `cancelled` for daily and
  // claim, and the popup offered to retry tasks that had not run.
  it('cancels only the tasks this round actually started', async () => {
    const run = await beginRun(['search'], { searches: 5, timeout: 60, closeTime: 5 });

    await stopRewards();

    const results = await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL);
    expect(results?.search).toEqual(expect.objectContaining({ status: 'cancelled', reason: '已停止' }));
    expect(results?.daily).toBeUndefined();
    expect(results?.claim).toBeUndefined();
    expect(await getStorageItem<TaskRunState>(RUN_KEY, StorageValues.LOCAL)).toBeNull();
    expect(run.id).toBeGreaterThan(0);
  });

  // Reading owns no tab, so its stop is the one place that has to end its run
  // record explicitly. Left behind, the record blocked every later start.
  it('cancels a read-only round, clears its alarms and ends its record', async () => {
    const run = await beginRun(['read'], { searches: 5, timeout: 60, closeTime: 5 });
    await setStorageItem(READ_PROGRESS_KEY, {
      runId: run.id, baseline: 3, max: 30, target: 11, submitted: 1, claimed: 1, isReading: true,
    }, StorageValues.LOCAL);
    await fakeBrowser.alarms.create(readAlarmName(run.id, 2), { delayInMinutes: 0.5 });

    await stopRewards();

    const results = await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL);
    expect(results?.read).toEqual(expect.objectContaining({ status: 'cancelled', reason: '已停止' }));
    expect(await getStorageItem<TaskRunState>(RUN_KEY, StorageValues.LOCAL)).toBeNull();
    const progress = await getStorageItem<ReadRunProgress>(READ_PROGRESS_KEY, StorageValues.LOCAL);
    expect(progress?.isReading).toBe(false);
    const readAlarms = (await fakeBrowser.alarms.getAll()).filter((alarm) => alarm.name.startsWith('readActivity'));
    expect(readAlarms).toHaveLength(0);
  });

  it('cancels an in-flight dashboard task without inventing the one that was off', async () => {
    await beginRun(['search', 'daily'], { searches: 5, timeout: 60, closeTime: 5 });

    await stopRewards();

    const results = await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL);
    expect(results?.search).toEqual(expect.objectContaining({ status: 'cancelled', reason: '已停止' }));
    expect(results?.daily).toEqual(expect.objectContaining({ status: 'cancelled', reason: '已停止' }));
    expect(results?.claim).toBeUndefined();
    const state = await getStorageItem<TaskRunState>(RUN_KEY, StorageValues.LOCAL);
    expect(state?.daily).toBe(true);
    expect(state?.search).toBe(false);
  });

  // Regression: the dashboard tab is untracked before its flags are cleared.
  // With search still running and its own tabs already gone, that used to drop
  // the sweep alarm, so a later worker death left the round blocking every start.
  it('keeps the tab sweep armed when the dashboard finishes during a search', async () => {
    vi.spyOn(fakeBrowser.tabs, 'create').mockResolvedValue({ id: 7 } as any);
    vi.spyOn(fakeBrowser.tabs, 'get').mockResolvedValue({ id: 7 } as any);
    vi.spyOn(fakeBrowser.tabs, 'remove').mockResolvedValue(undefined);
    vi.spyOn(fakeBrowser.tabs, 'query').mockResolvedValue([]);
    const messages = captureListeners(fakeBrowser.runtime.onMessage, 'addListener');
    vi.spyOn(fakeBrowser.runtime.onMessage, 'removeListener').mockImplementation(() => {});
    const run = await beginRun(['search', 'daily'], { searches: 5, timeout: 60, closeTime: 5 });

    const pending = openDailyRewards(run.id, { doDailySet: true, doClaim: false });
    for (let i = 0; i < 20 && messages.length === 0; i++) await vi.advanceTimersByTimeAsync(0);
    expect(messages.length).toBeGreaterThan(0);
    messages.forEach((listener) => listener(
      { action: 'dashboardDone', runId: run.id, daily: { status: 'completed' } },
      { tab: { id: 7 } }
    ));
    await vi.advanceTimersByTimeAsync(0);
    await flushPendingWork();
    await pending;

    const state = await getStorageItem<TaskRunState>(RUN_KEY, StorageValues.LOCAL);
    expect(state?.search).toBe(true);
    expect(state?.daily).toBe(false);
    expect((await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL))?.daily?.status).toBe('completed');
    expect(await fakeBrowser.alarms.get('closeStaleTabs')).toBeDefined();
  });

  it('records a stop as cancelled even when the dashboard then reports completed', async () => {
    vi.spyOn(fakeBrowser.tabs, 'create').mockResolvedValue({ id: 7 } as any);
    vi.spyOn(fakeBrowser.tabs, 'get').mockResolvedValue({ id: 7 } as any);
    vi.spyOn(fakeBrowser.tabs, 'remove').mockResolvedValue(undefined);
    vi.spyOn(fakeBrowser.tabs, 'query').mockResolvedValue([]);
    const messages = captureListeners(fakeBrowser.runtime.onMessage, 'addListener');
    vi.spyOn(fakeBrowser.runtime.onMessage, 'removeListener').mockImplementation(() => {});
    const run = await beginRun(['daily', 'claim'], { searches: 5, timeout: 60, closeTime: 5 });

    const pending = openDailyRewards(run.id, { doDailySet: true, doClaim: true });
    await requestStop();
    // The page answers after the stop, and claims both jobs completed. A script
    // on that page must not be able to turn the cancelled round into a success.
    messages.forEach((listener) => listener(
      { action: 'dashboardDone', runId: run.id, daily: { status: 'completed' }, claim: { status: 'completed' } },
      { tab: { id: 7 } }
    ));
    await vi.advanceTimersByTimeAsync(250);
    await flushPendingWork();
    await pending;

    const results = await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL);
    expect(results?.daily).toEqual(expect.objectContaining({ status: 'cancelled', reason: '已停止' }));
    expect(results?.claim).toEqual(expect.objectContaining({ status: 'cancelled', reason: '已停止' }));
    expect(await getStorageItem<TaskRunState>(RUN_KEY, StorageValues.LOCAL)).toBeNull();
  });

  it('runs again once the attempt date is no longer today', async () => {
    const urls = trackCreatedTabs();
    await seed({ active: false, autoDaily: true, claimPoints: false });
    await setStorageItem(ATTEMPTS_KEY, { daily: '2000-01-01' }, StorageValues.LOCAL);

    await handleDailyCheckAlarm({ name: 'dailyCheck' });
    await flushPendingWork();

    expect(urls).toEqual([DASHBOARD_URL]);
    expect((await getStorageItem<TaskAttempts>(ATTEMPTS_KEY, StorageValues.LOCAL))?.daily).toBe(localDateId());
  });

  it('does not resume a round from the old sync run keys', async () => {
    const urls = trackCreatedTabs();
    await seed({ active: false, autoDaily: false, isSearching: true, currentSearch: 3 });

    await handleStartup();
    await flushPendingWork();

    expect(urls).toEqual([]);
    expect(await getStorageItem<TaskRunState>(RUN_KEY, StorageValues.LOCAL)).toBeNull();
  });
});
