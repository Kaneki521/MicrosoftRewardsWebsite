// 「更多活动」的后台调度。
//
// 它打开 Rewards 的「积分赚取」页，让内容脚本逐张点击活动卡片；最后一张卡片
// 点下去之后开始计时，时间到了就关闭这些卡片打开的标签页，然后刷新页面核对
// 哪些卡片变成了「已完成」。
//
// 关闭哪些标签页：只关闭本轮点击期间由这个 Rewards 页新开的标签页。用户自己
// 打开的标签页不在范围内。
import { browser } from 'wxt/browser';
import { currentRun, endRun, isRunStopping, noteOffersTab, recordResult } from './taskRun';
import { trackTab, untrackTab } from './tabCleanup';
import { resolveWindowId, withWindowId } from './tabWindow';
import type { TaskResult } from '@/entrypoints/utils/runState';
import type { OfferClickOutcome, OfferVerifyOutcome } from '@/entrypoints/utils/offerFlow';

export const OFFERS_URL = 'https://rewards.bing.com/earn';

// 页面加载的等待上限。
const LOAD_TIMEOUT_MS = 30000;
// 内容脚本在一次点击流程里最多花的时间：等卡片渲染 20 秒 + 逐张点击的间隔。
const CLICK_FLOW_TIMEOUT_MS = 60000;
// 核对流程最多花的时间。
const VERIFY_FLOW_TIMEOUT_MS = 30000;
// 内容脚本在最后一张卡片点下去之后固定等待的时间，之后才向后台报告。
// 停留时间从点击那一刻算起，所以后台计时要把这段已经过去的时间扣掉。
const REPORT_DELAY_MS = 1500;
// 设置值的范围外输入回到这个默认值。
const DEFAULT_LINGER_SECONDS = 10;
const MAX_LINGER_SECONDS = 120;
// 子标签页在巡检里的兜底期限：停留时间 + 余量，超过就由巡检关闭。
const LINGER_HARD_LIMIT_MS = MAX_LINGER_SECONDS * 1000 + 60000;

interface OffersMessage {
    action?: string;
    runId?: number;
    outcome?: OfferClickOutcome | OfferVerifyOutcome | null;
}

type Step = 'click' | 'verify';

export async function openOffers(runId: number, lingerSeconds: number, windowId?: number): Promise<void> {
    const lingerMs = Math.min(Math.max(0, Number(lingerSeconds) || DEFAULT_LINGER_SECONDS) * 1000, MAX_LINGER_SECONDS * 1000);

    let tab: { id?: number };
    try {
        tab = await browser.tabs.create(
            withWindowId({ url: OFFERS_URL, active: true }, await resolveWindowId(windowId))
        );
    } catch (error) {
        // 标签页没打开，本轮到此为止；这里还没有标签页要关。
        await recordResult(runId, 'offers', { status: 'failed', reason: reasonOf(error) });
        await endRun(runId, 'offers');
        return;
    }
    const rewardsTabId = tab.id!;
    // 记下本轮的页面：它既是「已开始」的证据，也供巡检在后台被回收后关掉它。
    await noteOffersTab(runId, rewardsTabId).catch(() => {});
    // 点击期间由 Rewards 页新开的标签页。openerTabId 是浏览器记录的「由哪个
    // 标签页打开」，所以只有本轮的 Rewards 页打开的才会被记下。
    const opened = new Set<number>();
    const onCreated = (created: { id?: number; openerTabId?: number }): void => {
        if (created.openerTabId !== rewardsTabId || created.id == null) return;
        opened.add(created.id);
        // 登记到巡检：后台在计时期间被回收时，这些页面也不会一直留着。
        void trackTab(created.id, LINGER_HARD_LIMIT_MS).catch(() => {});
    };
    const onRemoved = (closedId: number): void => {
        // 用户手动关掉了 Rewards 页：后面的步骤都无法进行。用 finish 走统一出口，
        // 它会把已开的子标签页一起收掉并写结果。
        if (closedId === rewardsTabId) void finish({ status: 'unconfirmed', reason: 'Rewards 页面在核对前被关闭' });
    };
    browser.tabs.onCreated.addListener(onCreated);
    browser.tabs.onRemoved.addListener(onRemoved);

    // 本任务的唯一出口：先关掉本轮打开的标签页，再写结果、结束轮次标记。
    // 顺序不能反 —— 轮次标记一结束，新的一轮就可能开始并复用同一个标签页 id。
    const finish = async (result: TaskResult): Promise<void> => {
        browser.tabs.onCreated.removeListener(onCreated);
        browser.tabs.onRemoved.removeListener(onRemoved);
        await closeOpened(opened);
        await browser.tabs.remove(rewardsTabId).catch(() => {});
        await recordResult(runId, 'offers', result);
        await endRun(runId, 'offers');
    };

    try {
        if (await isRunStopping(runId)) {
            await finish({ status: 'cancelled', reason: '已停止' });
            return;
        }

        await waitForLoad(rewardsTabId);
        const click = await step(runId, rewardsTabId, 'click', CLICK_FLOW_TIMEOUT_MS, finish);
        if (click == null) return;
        const outcome = click as OfferClickOutcome | null;

        if (!outcome || outcome.clicked === 0) {
            const skipped = outcome?.plan.skipped.length ?? 0;
            await finish({
                status: 'not-needed',
                reason: skipped > 0 ? `没有可点击的活动（已跳过 ${skipped} 张不计分或已完成的卡片）` : '页面上没有活动卡片',
            });
            return;
        }

        // 停留时间从最后一张卡片点下去那一刻算起；内容脚本报告时已经过去了
        // REPORT_DELAY_MS，这里把它扣掉。等待期间按停止会提前结束。
        if (await waitUnless(Math.max(0, lingerMs - REPORT_DELAY_MS), runId)) {
            await finish({ status: 'cancelled', reason: '已停止' });
            return;
        }
        await closeOpened(opened);

        await waitForLoad(rewardsTabId, true);
        const verify = await step(runId, rewardsTabId, 'verify', VERIFY_FLOW_TIMEOUT_MS, finish);
        if (verify == null) return;
        await finish(resultOf(outcome, verify as OfferVerifyOutcome | null));
    } catch (error) {
        await finish({ status: 'failed', reason: reasonOf(error) });
    }
}

// 与内容脚本的一次往返：发消息并等待对应的结果消息。页面被关掉、本轮被停止
// 或超时都返回 null，此时结果已经由相应路径写过。
async function step(
    runId: number,
    tabId: number,
    stepName: Step,
    timeoutMs: number,
    finish: (result: TaskResult) => Promise<void>
): Promise<unknown | null> {
    return new Promise((resolve) => {
        let settled = false;
        const done = (value: unknown | null): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            browser.runtime.onMessage.removeListener(listener);
            resolve(value);
        };
        const listener = (message: OffersMessage, sender: { tab?: { id?: number } }): void => {
            const expected = stepName === 'click' ? 'offersClicked' : 'offersVerified';
            if (message.action !== expected || message.runId !== runId || sender.tab?.id !== tabId) return;
            done(message.outcome ?? null);
        };
        const timer = setTimeout(() => {
            void finish({
                status: 'unconfirmed',
                reason: stepName === 'click' ? 'Rewards 页面未返回点击结果' : '刷新后页面未返回卡片状态',
            }).then(() => done(null));
        }, timeoutMs);
        browser.runtime.onMessage.addListener(listener);
        browser.tabs
            .sendMessage(tabId, { action: 'runOffers', runId, step: stepName })
            .catch(() => {
                void finish({ status: 'failed', reason: '未能连接 Rewards 页面' }).then(() => done(null));
            });
    });
}

// 等待页面加载完成。reload=true 时先刷新页面。超时也继续往下走：之后的消息
// 发不出去时会由步骤自己的超时收尾。
function waitForLoad(tabId: number, reload = false): Promise<void> {
    return new Promise((resolve) => {
        let settled = false;
        const done = (): void => {
            if (settled) return;
            settled = true;
            browser.tabs.onUpdated.removeListener(listener);
            clearTimeout(giveUp);
            // 页面在 complete 之后还要一会儿才渲染出卡片区域。
            setTimeout(resolve, 500);
        };
        const listener = (updatedId: number, changeInfo: { status?: string }): void => {
            if (updatedId === tabId && changeInfo.status === 'complete') done();
        };
        browser.tabs.onUpdated.addListener(listener);
        const giveUp = setTimeout(done, LOAD_TIMEOUT_MS);
        if (reload) browser.tabs.reload(tabId).catch(() => done());
    });
}

// 等待指定时间；本轮在此期间被停止时提前返回 true。
async function waitUnless(ms: number, runId: number): Promise<boolean> {
    if (ms <= 0) return isRunStopping(runId);
    const until = Date.now() + ms;
    while (Date.now() < until) {
        if (await isRunStopping(runId)) return true;
        await new Promise<void>((resolve) => setTimeout(resolve, Math.min(250, until - Date.now())));
    }
    return false;
}

async function closeOpened(opened: Set<number>): Promise<void> {
    for (const id of opened) {
        await browser.tabs.remove(id).catch(() => {});
        await untrackTab(id).catch(() => {});
    }
    opened.clear();
}

// 巡检与停止共用的收尾：关掉本轮自己打开的 Rewards 页并写结果。子标签页在
// 巡检里另有登记，会按各自的期限被关闭。
export async function finishOffers(runId: number, result: TaskResult): Promise<void> {
    const state = await currentRun();
    const tabId = state?.id === runId ? state.offersTabId : undefined;
    if (tabId != null) await browser.tabs.remove(tabId).catch(() => {});
    await recordResult(runId, 'offers', result);
    await endRun(runId, 'offers');
}

// 点击数不当作完成数：以刷新后卡片是否显示「已完成」为准。
function resultOf(click: OfferClickOutcome, verify: OfferVerifyOutcome | null): TaskResult {
    const names = click.plan.cards.map((card) => card.title);
    if (!verify) return { status: 'unconfirmed', reason: `已打开 ${click.clicked} 个活动，但未能核对完成状态` };
    // 核对时仍显示为可点击（未完成）的卡片，且属于本次点击过的那些。
    const unfinished = verify.unfinished.filter((title) => names.includes(title));
    const done = click.clicked - unfinished.length;
    if (unfinished.length === 0) {
        return {
            status: 'completed',
            reason: `已打开 ${click.clicked} 个活动，全部显示已完成：${names.join('、')}`,
        };
    }
    return {
        status: 'unconfirmed',
        reason: `已打开 ${click.clicked} 个活动，${done} 个显示已完成；仍未完成：${unfinished.join('、')}（可调长「活动页停留秒数」后重试）`,
    };
}

function reasonOf(error: unknown): string {
    if (error instanceof Error && error.message) return error.message;
    return '未能打开 Rewards 页面';
}
