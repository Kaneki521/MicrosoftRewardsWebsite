(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { fakeBrowser } from 'wxt/testing';
import TaskResultsList from '@/entrypoints/components/TaskResults';
import type { CommandReceipt, TaskResults } from '@/entrypoints/utils/runState';
import type { ReadProgressView } from '@/entrypoints/hooks/useReadProgress';

// 阅读行的实时进度视图，两个用例组共用。
type View = ReadProgressView;

// Same formatter the component uses, so the expected text matches whatever
// timezone the test run is in.
const RESULT_TIME = new Intl.DateTimeFormat('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
});

// The retry sends its command and shows the background's answer on the row it
// belongs to. The send is mocked at the browser boundary, so what is exercised
// is the receipt path: a refusal becomes visible text on that row, an accepted
// retry adds nothing.
describe('TaskResults retry', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    fakeBrowser.reset();
    vi.restoreAllMocks();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  function render(results: TaskResults, isRunning = false, settingsNotReady = false): void {
    act(() => {
      root.render(<TaskResultsList results={results} isRunning={isRunning} settingsNotReady={settingsNotReady} />);
    });
  }

  function retryButton(): HTMLButtonElement {
    const el = host.querySelector<HTMLButtonElement>('.task-retry');
    if (!el) throw new Error('retry button missing');
    return el;
  }

  function answeredWith(receipt: CommandReceipt): void {
    vi.spyOn(fakeBrowser.runtime, 'sendMessage').mockResolvedValue(receipt as never);
  }

  it('shows the refusal reason on the row instead of ignoring the retry', async () => {
    render({ daily: { status: 'failed', reason: '页面未能打开' } });
    answeredWith({ accepted: false, reason: '该任务已关闭，请在设置中开启' });

    await act(async () => {
      retryButton().click();
    });

    const notes = host.querySelectorAll('.task-reason');
    expect(notes.length).toBe(2);
    expect(host.textContent).toContain('该任务已关闭，请在设置中开启');
  });

  it('adds no note when the retry is accepted', async () => {
    render({ daily: { status: 'failed', reason: '页面未能打开' } });
    answeredWith({ accepted: true });

    await act(async () => {
      retryButton().click();
    });

    expect(host.querySelectorAll('.task-reason').length).toBe(1);
  });

  it('disables the retry button while its receipt is in flight', async () => {
    render({ daily: { status: 'failed', reason: '页面未能打开' } });
    let answer!: (receipt: CommandReceipt) => void;
    vi.spyOn(fakeBrowser.runtime, 'sendMessage').mockReturnValue(
      new Promise<CommandReceipt>((resolve) => { answer = resolve; }) as never
    );

    await act(async () => {
      retryButton().click();
    });

    expect(retryButton().disabled).toBe(true);
    expect(fakeBrowser.runtime.sendMessage).toHaveBeenCalledTimes(1);

    await act(async () => {
      answer({ accepted: true });
    });

    expect(retryButton().disabled).toBe(false);
    expect(fakeBrowser.runtime.sendMessage).toHaveBeenCalledTimes(1);
  });

  // Regression: the row keeps its state across rounds (it is keyed by task
  // kind), so a refusal the previous round collected used to resurface the
  // moment the new round's running state ended. A fresh result object drops it.
  it('drops a stale refusal once a new round replaces the row result', async () => {
    render({ daily: { status: 'failed', reason: '页面未能打开' } });
    answeredWith({ accepted: false, reason: '该任务已关闭，请在设置中开启' });

    await act(async () => {
      retryButton().click();
    });
    expect(host.textContent).toContain('该任务已关闭，请在设置中开启');

    render({ daily: { status: 'running' } }, true);
    render({ daily: { status: 'completed' } }, false);

    expect(host.textContent).not.toContain('该任务已关闭，请在设置中开启');
  });

  // A retry runs on the stored settings, so the settings' read/save state gates
  // it the way it gates the main start button. dispatchEvent reaches the
  // handler where the disabled attribute would stop a real click, so the
  // handler's own guard is what stops the send.
  it('holds the retry while the settings are not ready and releases it when they are', async () => {
    answeredWith({ accepted: true });
    render({ daily: { status: 'failed', reason: '页面未能打开' } }, false, true);

    expect(retryButton().disabled).toBe(true);
    await act(async () => {
      retryButton().dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });
    expect(fakeBrowser.runtime.sendMessage).not.toHaveBeenCalled();

    render({ daily: { status: 'failed', reason: '页面未能打开' } }, false, false);
    expect(retryButton().disabled).toBe(false);
    await act(async () => {
      retryButton().click();
    });
    expect(fakeBrowser.runtime.sendMessage).toHaveBeenCalledWith({ action: 'popup', only: ['daily'] });
  });
});

// A single-task retry keeps the other tasks' rows from the rounds that last
// ran them. Those rows must say which round they came from and when, so kept
// results are never read as this round's own work — and this round's rows are
// never mistaken for older ones.
describe('TaskResults 轮次标注', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    fakeBrowser.reset();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  function render(results: TaskResults, isRunning = false, runId?: number | null): void {
    act(() => {
      root.render(<TaskResultsList results={results} isRunning={isRunning} runId={runId} />);
    });
  }

  function metas(): HTMLElement[] {
    return Array.from(host.querySelectorAll<HTMLElement>('.task-meta'));
  }

  function itemOf(label: string): HTMLElement | null {
    return Array.from(host.querySelectorAll<HTMLElement>('.task-item')).find((el) => el.textContent?.includes(label)) ?? null;
  }

  const at = (hours: number, minutes: number): number => new Date(2026, 10, 7, hours, minutes).getTime();

  it('marks the kept rows of a running retry round, not its own running row', () => {
    render({
      search: { status: 'running', runId: 2 },
      daily: { status: 'completed', runId: 1, at: at(14, 32) },
      claim: { status: 'failed', reason: '页面未能打开', runId: 1, at: at(14, 32) },
    }, true, 2);

    expect(metas().length).toBe(2);
    const expected = `来自上一轮 · ${RESULT_TIME.format(at(14, 32))}`;
    expect(itemOf('每日活动')?.textContent).toContain(expected);
    expect(itemOf('领取积分')?.textContent).toContain(expected);
    // This round's own task shows its live status, with no round annotation.
    expect(itemOf('搜索')?.textContent).toContain('进行中');
    expect(itemOf('搜索')?.querySelector('.task-meta')).toBeNull();
  });

  it('leaves the newest round’s rows unmarked once idle and marks the older ones', () => {
    render({
      search: { status: 'completed', runId: 2, at: at(15, 10) },
      daily: { status: 'completed', runId: 1, at: at(14, 32) },
    }, false, null);

    expect(itemOf('搜索')?.querySelector('.task-meta')).toBeNull();
    expect(itemOf('每日活动')?.textContent).toContain(`来自上一轮 · ${RESULT_TIME.format(at(14, 32))}`);
  });

  // Results stored before the round and time were recorded have neither field.
  // Alone they are the latest results and stay unannotated — no time is
  // invented for them; next to a marked row they are the older ones and say
  // which round they came from, still without a made-up time.
  it('shows legacy rows without a time, conservatively', () => {
    render({ search: { status: 'completed' }, daily: { status: 'completed' } }, false, null);
    expect(metas().length).toBe(0);

    render({ search: { status: 'completed' }, daily: { status: 'completed', runId: 3, at: at(16, 0) } }, false, null);
    expect(itemOf('搜索')?.textContent).toContain('来自上一轮');
    expect(itemOf('搜索')?.textContent).not.toContain('·');
    expect(itemOf('每日活动')?.querySelector('.task-meta')).toBeNull();
  });

  it('keeps the retry offer on a kept failed row from an earlier round', () => {
    render({
      search: { status: 'completed', runId: 2, at: at(15, 10) },
      daily: { status: 'failed', reason: '页面未能打开', runId: 1, at: at(14, 32) },
    }, false, null);

    const daily = itemOf('每日活动');
    expect(daily?.textContent).toContain('来自上一轮');
    expect(daily?.querySelector('.task-retry')).not.toBeNull();
  });
});

// 手动入口（A08）：每日活动与领取的结果无法自动确认时（未知类型的卡片、
// 需要实际作答的活动、或页面结构不可判读），行内提供“打开页面”的入口，
// 由用户在页面上自己处理；搜索不提供——它的执行结果不依赖页面识别。
describe('TaskResults 手动入口', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    fakeBrowser.reset();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  function render(results: TaskResults, isRunning = false): void {
    act(() => {
      root.render(<TaskResultsList results={results} isRunning={isRunning} />);
    });
  }

  function itemOf(label: string): HTMLElement | null {
    return Array.from(host.querySelectorAll<HTMLElement>('.task-item')).find((el) => el.textContent?.includes(label)) ?? null;
  }

  function manualLink(label: string): HTMLAnchorElement | null {
    return itemOf(label)?.querySelector<HTMLAnchorElement>(`a[aria-label="打开页面处理${label}"]`) ?? null;
  }

  it('offers the page entry on an unconfirmed daily row', () => {
    render({ daily: { status: 'unconfirmed', reason: '已点击 3 张卡片，页面没有完成标记（识别器 v1）' } });

    const link = manualLink('每日活动');
    expect(link).not.toBeNull();
    expect(link?.getAttribute('href')).toBe('https://rewards.bing.com/dashboard');
    expect(link?.getAttribute('target')).toBe('_blank');
    expect(link?.getAttribute('rel')).toBe('noopener noreferrer');
  });

  it('offers the page entry on a failed claim row (for instance signed out)', () => {
    render({ claim: { status: 'failed', reason: '未登录' } });

    expect(manualLink('领取积分')).not.toBeNull();
  });

  it('offers no page entry on rows that need no handling', () => {
    render({
      search: { status: 'unconfirmed', reason: 'x' },
      daily: { status: 'completed' },
      claim: { status: 'not-needed' },
    });

    expect(manualLink('搜索')).toBeNull();
    expect(manualLink('每日活动')).toBeNull();
    expect(manualLink('领取积分')).toBeNull();
  });

  it('hides the page entry while the round is still running', () => {
    render({ daily: { status: 'unconfirmed', reason: 'x' } }, true);

    expect(manualLink('每日活动')).toBeNull();
  });
});

// 阅读任务是唯一有“等待起跑”中间态的任务：搜索还开着时它只是排队，
// 起跑后才有提交进度。这一行必须能分别说明这两件事。
describe('TaskResults 阅读任务行', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    fakeBrowser.reset();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  function renderRead(readProgress: View, readWaitingForSearch: boolean): void {
    act(() => {
      root.render(
        <TaskResultsList
          results={{ read: { status: 'running', runId: 7 } }}
          isRunning
          readProgress={readProgress}
          readDelaySeconds={20}
          readWaitingForSearch={readWaitingForSearch}
        />
      );
    });
  }

  it('等待搜索结束时显示待执行与等待说明', () => {
    renderRead({ isLoaded: true, runId: 7, isReading: false, submitted: 0, target: 11, max: 30, credited: 0, balance: 0 }, true);

    expect(host.textContent).toContain('待执行');
    expect(host.textContent).toContain('等待搜索任务结束');
    expect(host.textContent).toContain('20');
    expect(host.querySelector('[role="progressbar"]')).toBeNull();
  });

  it('提交中显示执行中、行内提交次数与本轮到账积分', () => {
    renderRead({ isLoaded: true, runId: 7, isReading: true, submitted: 3, target: 11, max: 30, credited: 9, balance: 50111 }, false);

    expect(host.textContent).toContain('执行中');
    expect(host.textContent).toContain('11');
    // 提交次数与积分分开显示：进度条数的是次数，积分是本题真的到账。
    expect(host.textContent).toContain('本轮到账 9 分（目标 30 分）');
    expect(host.querySelector('[role="progressbar"]')).not.toBeNull();
  });
});

// 阅读的“已完成”只代表本轮观察到的到账，服务端可能还有余量（当天在别处读过一部分），
// 所以已完成行保留入口：点一下继续提交，而不是只探一次。
describe('TaskResults 阅读任务重试入口', () => {
  let host: HTMLDivElement;
  let root: Root;

  beforeEach(() => {
    fakeBrowser.reset();
    vi.restoreAllMocks();
    host = document.createElement('div');
    document.body.appendChild(host);
    root = createRoot(host);
  });

  afterEach(() => {
    act(() => root.unmount());
    host.remove();
  });

  function render(results: TaskResults, isRunning = false): void {
    act(() => {
      root.render(<TaskResultsList results={results} isRunning={isRunning} />);
    });
  }

  it('已完成的阅读行仍有入口，按钮写“继续”且按 only: read 发起', async () => {
    render({ read: { status: 'completed', reason: '阅读任务已完成：本轮到账 30 分（提交 10 次）' } });
    const button = host.querySelector<HTMLButtonElement>('.task-retry');
    expect(button).not.toBeNull();
    expect(button?.getAttribute('aria-label')).toContain('继续跑阅读任务');
    expect(button?.textContent).toContain('继续');
    vi.spyOn(fakeBrowser.runtime, 'sendMessage').mockResolvedValue({ accepted: true } as never);

    await act(async () => {
      button!.click();
    });

    expect(fakeBrowser.runtime.sendMessage).toHaveBeenCalledWith({ action: 'popup', only: ['read'] });
  });

  it('待确认的阅读行按钮文字是重试，不是继续', () => {
    render({ read: { status: 'unconfirmed', reason: '已提交 11 次（单轮上限 11 次），本轮到账 11 分' } });
    const button = host.querySelector<HTMLButtonElement>('.task-retry');
    expect(button?.textContent).toContain('重试');
    expect(button?.textContent).not.toContain('继续');
  });

  it('已完成的搜索行没有入口', () => {
    render({ search: { status: 'completed', reason: '搜索已完成' } });
    expect(host.querySelector('.task-retry')).toBeNull();
  });

  it('已签到的每日签到行仍有强制重试按钮，文字是「签到」', async () => {
    render({ checkin: { status: 'completed', reason: '已签到：+5 分（账号总分 6874）' } });
    const button = host.querySelector<HTMLButtonElement>('.task-retry');
    expect(button).not.toBeNull();
    expect(button?.getAttribute('aria-label')).toContain('强制重试签到');
    expect(button?.textContent).toContain('签到');
    vi.spyOn(fakeBrowser.runtime, 'sendMessage').mockResolvedValue({ accepted: true } as never);

    await act(async () => {
      button!.click();
    });

    expect(fakeBrowser.runtime.sendMessage).toHaveBeenCalledWith({ action: 'popup', only: ['checkin'] });
  });

  it('无需执行的签到行也有强制重试按钮', () => {
    render({ checkin: { status: 'not-needed', reason: '服务端显示今天已经签到过了' } });
    expect(host.querySelector('.task-retry')).not.toBeNull();
  });

  it('重试运行期间不给按钮，避免重复提交', () => {
    render({ read: { status: 'completed' } }, true);
    expect(host.querySelector('.task-retry')).toBeNull();
  });

  function renderWithProgress(results: TaskResults, progress: View, runId: number): void {
    act(() => {
      root.render(<TaskResultsList results={results} isRunning={false} runId={runId} readProgress={progress} />);
    });
  }

  it('已完成的阅读行给出本轮提交次数与到账积分，避免次数被读成分数', () => {
    renderWithProgress(
      { read: { status: 'completed', runId: 7, reason: '阅读任务已完成：本轮到账 30 分（提交 10 次）' } },
      { isLoaded: true, runId: 7, isReading: false, submitted: 10, target: 11, max: 30, credited: 30, balance: 50132 },
      7
    );

    expect(host.textContent).toContain('本轮提交 10 次');
    expect(host.textContent).toContain('到账 30 分');
  });

  it('进度记录属于别的轮次时不配对，不贴别轮次数', () => {
    renderWithProgress(
      { read: { status: 'completed', runId: 7, reason: '阅读任务已完成：本轮到账 30 分（提交 10 次）' } },
      { isLoaded: true, runId: 6, isReading: false, submitted: 11, target: 11, max: 30, credited: 30, balance: 50132 },
      7
    );

    expect(host.textContent).not.toContain('本轮提交');
  });
});
