// @vitest-environment node
import { describe, it, expect, beforeEach } from 'vitest';
import { fakeBrowser } from 'wxt/testing';
import { getStorageItem, setStorageItem } from '@/entrypoints/hooks/useStorage';
import { StorageValues } from '@/entrypoints/enums/storageValues';
import { ATTEMPTS_KEY, ATTEMPT_RUNS_KEY, RESULTS_KEY, RUN_KEY, SEARCH_GRANTS_KEY, STEP_KEY, TASK_KINDS, type TaskAttemptRuns, type TaskAttempts, type TaskResults, type TaskRunState } from '@/entrypoints/utils/runState';
import { abandonRun, beginRun, beginStartupCleanup, clearSearchGrantsBefore, endRun, endStartupCleanup, noteAttempt, noteDashboardStart, noteDashboardTab, noteSearchTab, readSearchGrants, recordResult, requestStop, settleUnresolved, writeProgressIfRunning } from './taskRun';
import { PROGRESS_KEY, type RunProgress } from '@/entrypoints/utils/runState';
import { READ_PROGRESS_KEY } from '@/entrypoints/utils/readTask';

describe('recordResult', () => {
  beforeEach(() => fakeBrowser.reset());

  it('keeps the first settled result and ignores a repeat', async () => {
    const run = await beginRun(['claim'], { searches: 5, timeout: 60, closeTime: 5 });

    expect(await recordResult(run.id, 'claim', { status: 'unconfirmed', reason: '已点击，未出现完成状态' })).toBe(true);
    expect(await recordResult(run.id, 'claim', { status: 'completed' })).toBe(false);

    const results = await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL);
    expect(results?.claim).toMatchObject({ status: 'unconfirmed', reason: '已点击，未出现完成状态' });
    // The settled row names the round and the moment it was written, so the
    // popup can show which round a kept result came from and when.
    expect(results?.claim?.runId).toBe(run.id);
    expect(typeof results?.claim?.at).toBe('number');
  });

  it('rejects a result for a round that is no longer current', async () => {
    const first = await beginRun(['daily'], { searches: 5, timeout: 60, closeTime: 5 });
    await endRun(first.id, 'daily');
    const second = await beginRun(['daily'], { searches: 5, timeout: 60, closeTime: 5 });

    expect(await recordResult(first.id, 'daily', { status: 'completed' })).toBe(false);

    const results = await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL);
    expect(results?.daily?.status).toBe('running');
    expect((await getStorageItem<TaskRunState>(RUN_KEY, StorageValues.LOCAL))?.id).toBe(second.id);
  });
});

describe('settleUnresolved', () => {
  beforeEach(() => fakeBrowser.reset());

  // Regression: a missing result was treated as unresolved, so stopping a
  // search-only round wrote `cancelled` for daily and claim. The popup then
  // listed tasks that never ran and offered to retry them.
  it('does not invent a result for a task this round never started', async () => {
    const run = await beginRun(['search'], { searches: 5, timeout: 60, closeTime: 5 });

    await settleUnresolved(run.id, ['search', 'daily', 'claim'], { status: 'cancelled', reason: '已停止' });

    const results = await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL);
    expect(results?.search).toMatchObject({ status: 'cancelled', reason: '已停止' });
    expect(results?.search?.runId).toBe(run.id);
    expect(typeof results?.search?.at).toBe('number');
    expect(results?.daily).toBeUndefined();
    expect(results?.claim).toBeUndefined();
  });

  it('leaves a result that already settled', async () => {
    const run = await beginRun(['search', 'daily'], { searches: 5, timeout: 60, closeTime: 5 });
    await recordResult(run.id, 'daily', { status: 'completed' });

    await settleUnresolved(run.id, ['search', 'daily', 'claim'], { status: 'cancelled', reason: '已停止' });

    const results = await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL);
    expect(results?.daily).toMatchObject({ status: 'completed' });
    expect(results?.search).toMatchObject({ status: 'cancelled', reason: '已停止' });
    expect(results?.claim).toBeUndefined();
  });
});

// The stored results are each task's most recent outcome. A single-task retry
// is a round of its own that runs one task, and it must not wipe the other
// tasks' last results: after retrying the search, the daily and claim rows
// from the round that ran them stay readable, still naming that round.
describe('beginRun keeps the other tasks’ last results', () => {
  beforeEach(() => fakeBrowser.reset());

  it('keeps the previous round’s settled rows through a single-task round', async () => {
    const first = await beginRun(['search', 'daily', 'claim'], { searches: 5, timeout: 60, closeTime: 5 });
    await recordResult(first.id, 'daily', { status: 'completed' });
    await recordResult(first.id, 'claim', { status: 'not-needed' });
    await endRun(first.id, 'search');
    await endRun(first.id, 'daily');
    await endRun(first.id, 'claim');

    const second = await beginRun(['search'], { searches: 5, timeout: 60, closeTime: 5 });

    const results = await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL);
    // The retried task belongs to the new round; the kept rows still name the
    // round and time they were written in.
    expect(results?.search).toEqual({ status: 'running', runId: second.id });
    expect(results?.daily).toMatchObject({ status: 'completed', runId: first.id });
    expect(results?.claim).toMatchObject({ status: 'not-needed', runId: first.id });
    expect(typeof results?.daily?.at).toBe('number');
    expect(typeof results?.claim?.at).toBe('number');
  });

  // A row still `running` while no round exists belongs to nothing: its round
  // is gone and no result ever settled it. Keeping it would show "in flight"
  // for a round that no longer exists.
  it('drops a stale running row instead of carrying it over', async () => {
    await setStorageItem(RESULTS_KEY, {
      search: { status: 'completed', runId: 1, at: 1 },
      daily: { status: 'running' },
    }, StorageValues.LOCAL);

    const run = await beginRun(['search'], { searches: 5, timeout: 60, closeTime: 5 });

    const results = await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL);
    expect(results?.daily).toBeUndefined();
    expect(results?.search).toEqual({ status: 'running', runId: run.id });
  });

  it('stamps the restart-abandoned results with the round they belong to', async () => {
    const run = await beginRun(['search', 'daily'], { searches: 5, timeout: 60, closeTime: 5 });

    await abandonRun('浏览器已重启，未能确认结果');

    const results = await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL);
    expect(results?.search).toMatchObject({ status: 'unconfirmed', reason: '浏览器已重启，未能确认结果', runId: run.id });
    expect(results?.daily).toMatchObject({ status: 'unconfirmed', runId: run.id });
    expect(typeof results?.search?.at).toBe('number');
    expect(await getStorageItem<TaskRunState>(RUN_KEY, StorageValues.LOCAL)).toBeNull();
  });
});

describe('writeProgressIfRunning', () => {
  beforeEach(() => fakeBrowser.reset());

  // Regression: the round was checked and the write queued separately, so a stop
  // or a new round could land in the gap and the stale step then overwrote the
  // new round's count.
  it('refuses to write once the round has been replaced', async () => {
    const first = await beginRun(['search'], { searches: 5, timeout: 60, closeTime: 5 });
    await requestStop();
    await endRun(first.id, 'search');
    const second = await beginRun(['search'], { searches: 5, timeout: 60, closeTime: 5 });
    await writeProgressIfRunning(second.id, { opened: 1, total: 5, isSearching: true });

    const written = await writeProgressIfRunning(first.id, { opened: 4, total: 5, isSearching: true });

    expect(written).toBe(false);
    expect(await getStorageItem<RunProgress>(PROGRESS_KEY, StorageValues.LOCAL)).toMatchObject({ opened: 1 });
  });

  it('refuses to write for a round that has been stopped', async () => {
    const run = await beginRun(['search'], { searches: 5, timeout: 60, closeTime: 5 });
    await requestStop();

    const written = await writeProgressIfRunning(run.id, { opened: 3, total: 5, isSearching: true });

    expect(written).toBe(false);
  });

  it('writes for the live round', async () => {
    const run = await beginRun(['search'], { searches: 5, timeout: 60, closeTime: 5 });

    const written = await writeProgressIfRunning(run.id, { opened: 2, total: 5, isSearching: true });

    expect(written).toBe(true);
    expect(await getStorageItem<RunProgress>(PROGRESS_KEY, StorageValues.LOCAL)).toMatchObject({ opened: 2 });
  });
});


// Startup cleanup must not kill a round the daily alarm started while the
// browser was launching, and a round abandoned before any task began must not
// consume the day's attempt for work that never happened.
describe('abandonRun at startup', () => {
  beforeEach(() => fakeBrowser.reset());

  const CONFIG = { searches: 5, timeout: 60, closeTime: 5 };
  const TODAY = '2026-11-30';

  it('leaves a round started in the current session alone', async () => {
    const run = await beginRun(['search'], CONFIG);

    await abandonRun('浏览器已重启，未能确认结果', {
      runId: run.id,
      sessionStartedAt: performance.timeOrigin,
    });

    expect((await getStorageItem<TaskRunState>(RUN_KEY, StorageValues.LOCAL))?.id).toBe(run.id);
    expect((await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL))?.search?.status).toBe('running');
  });

  it('marks a round that never began as not-started and rolls its attempts back', async () => {
    const run = await beginRun([...TASK_KINDS], CONFIG);
    for (const kind of TASK_KINDS) await noteAttempt(kind, TODAY, run.id);

    await abandonRun('浏览器已重启，未能确认结果', {
      runId: run.id,
      sessionStartedAt: Date.now() + 1000,
    });

    const results = await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL);
    for (const kind of TASK_KINDS) {
      expect(results?.[kind]).toMatchObject({ status: 'not-started', reason: '浏览器已重启，任务未开始' });
    }
    expect(await getStorageItem<TaskAttempts>(ATTEMPTS_KEY, StorageValues.LOCAL)).toEqual({});
    expect(await getStorageItem<TaskAttemptRuns>(ATTEMPT_RUNS_KEY, StorageValues.LOCAL)).toEqual({});
    expect(await getStorageItem(RUN_KEY, StorageValues.LOCAL)).toBeNull();
  });

  it('keeps the attempt and reports unconfirmed once a task actually began', async () => {
    const run = await beginRun(['search', 'daily', 'read'], CONFIG);
    for (const kind of ['search', 'daily', 'read'] as const) await noteAttempt(kind, TODAY, run.id);
    await setStorageItem(STEP_KEY, 1, StorageValues.LOCAL);
    await setStorageItem(PROGRESS_KEY, { opened: 1, total: 5, isSearching: true }, StorageValues.LOCAL);
    await noteDashboardTab(run.id, 7, Date.now() + 90000);
    await setStorageItem(READ_PROGRESS_KEY, {
      runId: run.id, baseline: 3, max: 30, target: 11, submitted: 1, claimed: 1, isReading: true,
    }, StorageValues.LOCAL);

    await abandonRun('浏览器已重启，未能确认结果', {
      runId: run.id,
      sessionStartedAt: Date.now() + 1000,
    });

    const results = await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL);
    for (const kind of ['search', 'daily', 'read'] as const) {
      expect(results?.[kind]).toMatchObject({ status: 'unconfirmed', reason: '浏览器已重启，未能确认结果' });
    }
    expect(await getStorageItem<TaskAttempts>(ATTEMPTS_KEY, StorageValues.LOCAL)).toMatchObject({
      search: TODAY, daily: TODAY, read: TODAY,
    });
  });

  // The dashboard is marked started before its tab exists. A startup that lands
  // in that gap must keep the attempt, or a claim could be pressed twice.
  it('treats a dashboard marked started before its tab id as begun', async () => {
    const run = await beginRun(['daily', 'claim'], CONFIG);
    for (const kind of ['daily', 'claim'] as const) await noteAttempt(kind, TODAY, run.id);
    await noteDashboardStart(run.id);

    await abandonRun('浏览器已重启，未能确认结果', {
      runId: run.id,
      sessionStartedAt: Date.now() + 1000,
    });

    const results = await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL);
    expect(results?.daily?.status).toBe('unconfirmed');
    expect(results?.claim?.status).toBe('unconfirmed');
    expect(await getStorageItem<TaskAttempts>(ATTEMPTS_KEY, StorageValues.LOCAL)).toMatchObject({
      daily: TODAY, claim: TODAY,
    });
  });

  it('refuses a new round while startup cleanup is closing the old one', async () => {
    beginStartupCleanup();
    try {
      expect(await beginRun(['search'], CONFIG)).toEqual({ id: 0, started: false });
    } finally {
      endStartupCleanup();
    }
    expect((await beginRun(['search'], CONFIG)).started).toBe(true);
  });

  it('drops grants from an earlier session and keeps the current round’s', async () => {
    const run = await beginRun(['search'], CONFIG);
    await noteSearchTab(run.id, 1);
    await setStorageItem(SEARCH_GRANTS_KEY, { '1': run.id, '2': run.id - 1000 }, StorageValues.LOCAL);

    await clearSearchGrantsBefore(run.id);

    expect(await readSearchGrants()).toEqual({ '1': run.id });
    expect(await getStorageItem(SEARCH_GRANTS_KEY, StorageValues.LOCAL)).toEqual({ '1': run.id });
  });

  it('does not roll back an attempt written by an earlier round', async () => {
    // Simulate an earlier round today: the date and mapping name a different id.
    await setStorageItem(ATTEMPTS_KEY, { search: TODAY }, StorageValues.LOCAL);
    await setStorageItem(ATTEMPT_RUNS_KEY, { search: 999 }, StorageValues.LOCAL);
    const run = await beginRun(['search'], CONFIG);

    await abandonRun('浏览器已重启，未能确认结果', {
      runId: run.id,
      sessionStartedAt: Date.now() + 1000,
    });

    expect(await getStorageItem<TaskAttempts>(ATTEMPTS_KEY, StorageValues.LOCAL)).toMatchObject({ search: TODAY });
    expect((await getStorageItem<TaskResults>(RESULTS_KEY, StorageValues.LOCAL))?.search?.status).toBe('not-started');
  });
});
