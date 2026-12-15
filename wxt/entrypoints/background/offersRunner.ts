// 「更多活动」的后台调度。
//
// 它打开 Rewards 的「积分赚取」页，让内容脚本逐张点击活动卡片；最后一张卡片
// 点下去之后开始计时，时间到了就关闭这些卡片打开的标签页，然后刷新页面核对
// 哪些卡片变成了「已完成」。
//
// 关闭哪些标签页：只关闭本轮点击期间由这个 Rewards 页新开的标签页。用户自己
// 打开的标签页不在范围内。
import { browser } from 'wxt/browser';
import {
    currentRun,
    endRun,
    extendOffersDeadline,
    isRunStopping,
    noteOffersDeadline,
    noteOffersTab,
    recordResult,
    revokeAttempt,
} from './taskRun';
import { trackTab, untrackTab } from './tabCleanup';
import { ensureCleanupAlarm } from './cleanupAlarm';
import { localDateId } from '@/entrypoints/utils/localDate';
import { logEvent } from '@/entrypoints/utils/debugLog';
import { resolveWindowId, withWindowId } from './tabWindow';
import type { TaskResult } from '@/entrypoints/utils/runState';
import { skipSummary, type OfferClickOutcome, type OfferVerifyOutcome } from '@/entrypoints/utils/offerFlow';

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

// 报警迟到多久仍算“正常等待”。超过这个余量的轮次由巡检判为中断。
export const OFFERS_WAKE_ALLOWANCE_MS = 120000;
// 轮次记录里没有 offersDeadline 时（旧记录，或还没来得及写就断了）的推算时限。
// 与阅读同一量级：正常情况下整轮几分钟内收尾，15 分钟足够判中断。
export const OFFERS_ROUND_FALLBACK_MS = 15 * 60 * 1000;

// 页面跳转后等它回到 /earn 的上限。
const RETURN_TIMEOUT_MS = 30000;

// 一轮「更多活动」从开始到收尾的最长正常耗时：加载 + 点击 + 停留 + 核对。
function lifetimeMs(lingerMs: number): number {
    return LOAD_TIMEOUT_MS + CLICK_FLOW_TIMEOUT_MS + lingerMs + VERIFY_FLOW_TIMEOUT_MS;
}

// 看门狗报警名。它是一条一次性的耐久报警：后台在等页面时被回收，没有它这一轮
// 会一直停在 running，直到用户手动停止。
const WATCHDOG_PREFIX = 'offersWatch';

function watchdogName(runId: number): string {
    return `${WATCHDOG_PREFIX}:${runId}`;
}

export function isOffersWatchAlarm(name: string): boolean {
    return name.startsWith(`${WATCHDOG_PREFIX}:`);
}

function parseWatchdog(name: string): number | null {
    const match = new RegExp(`^${WATCHDOG_PREFIX}:(\\d+)$`).exec(name);
    return match ? Number(match[1]) : null;
}

interface OffersMessage {
    action?: string;
    runId?: number;
    outcome?: OfferClickOutcome | OfferVerifyOutcome | null;
    // 点击进度（action === 'offersProgress'）。
    clicked?: number;
    total?: number;
    // 每张卡片的开始/完成/中止，供日志分辨“点了几张、第三张为什么没点”。
    event?: 'start' | 'ok' | 'stop';
    title?: string;
    reason?: string;
}

type Step = 'click' | 'verify';

// step 检测到页面跳转/刷新时置位：调用方据此等页面回来，而不是直接判失败。
// 每次开跑时重置，避免上一轮的残留影响这一轮。
let abortedByNavigation = false;

export async function openOffers(runId: number, lingerSeconds: number, windowId?: number): Promise<void> {
    const lingerMs = Math.min(Math.max(0, Number(lingerSeconds) || DEFAULT_LINGER_SECONDS) * 1000, MAX_LINGER_SECONDS * 1000);

    // 先把两条兜底挂上，再开始任何等待：
    // - 巡检：一分钟一次，按 offersDeadline 判中断（以前只有阅读会挂它，
    //   于是“只跑更多活动”的轮次一旦后台被回收就再也没人收尾）；
    // - 看门狗：一条一次性耐久报警，即使巡检没跑到也会在整轮时限之后把人叫起来。
    await ensureCleanupAlarm().catch(() => {});
    await armWatchdog(runId, lifetimeMs(lingerMs));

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
    abortedByNavigation = false;
    // 记下本轮的页面：它既是「已开始」的证据，也供巡检在后台被回收后关掉它。
    await noteOffersTab(runId, rewardsTabId).catch(() => {});
    // 先给一个整轮期限，后面的每一步都会把它往后推。
    await noteOffersDeadline(runId, Date.now() + lifetimeMs(lingerMs) + OFFERS_WAKE_ALLOWANCE_MS).catch(() => {});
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
        if (closedId === rewardsTabId) {
            void finish({ status: 'unconfirmed', reason: 'Rewards 页面在核对前被关闭' }, { revokeAttempt: true });
        }
    };
    browser.tabs.onCreated.addListener(onCreated);
    browser.tabs.onRemoved.addListener(onRemoved);

    // 本任务的唯一出口：先关掉本轮打开的标签页，再写结果、结束轮次标记。
    // 顺序不能反 —— 轮次标记一结束，新的一轮就可能开始并复用同一个标签页 id。
    const finish = async (result: TaskResult, options: { revokeAttempt?: boolean } = {}): Promise<void> => {
        browser.tabs.onCreated.removeListener(onCreated);
        browser.tabs.onRemoved.removeListener(onRemoved);
        await closeOpened(opened);
        await browser.tabs.remove(rewardsTabId).catch(() => {});
        await recordResult(runId, 'offers', result);
        // 停掉或被打断的轮次没有把今天的活动做完：把当天尝试还回去，让下一次
        // 自动检查还能补跑一次，而不是被一次卡死占掉整天的机会。
        if (options.revokeAttempt) await revokeAttempt(runId, 'offers', localDateId()).catch(() => {});
        await endRun(runId, 'offers');
        await logEvent('offers', 'offers.finish', {
            runId,
            d: { status: result.status, reason: (result.reason ?? '').slice(0, 60), revoked: Boolean(options.revokeAttempt) },
        });
        // 一次性的看门狗不再需要：本轮已经有结果了。
        await safeAlarmCall(() => browser.alarms.clear(watchdogName(runId)));
    };

    try {
        if (await isRunStopping(runId)) {
            await finish({ status: 'cancelled', reason: '已停止' }, { revokeAttempt: true });
            return;
        }

        await logEvent('offers', 'offers.tab.opened', { runId, d: { tabId: rewardsTabId, lingerMs } });
        await waitForLoad(rewardsTabId);
        await logEvent('offers', 'offers.page.loaded', { runId });
        let click = await step(runId, rewardsTabId, 'click', CLICK_FLOW_TIMEOUT_MS, finish);
        // 页面在点击过程中发生了跳转/刷新。等待它回来：地址还是 /earn 就继续点
        // 剩余的卡片（定位按标题+链接，重排与刷新都不影响），跳去了别处才中止。
        if (click == null && abortedByNavigation) {
            const back = await waitForEarnReturn(runId, rewardsTabId, finish);
            if (!back) return;
            await logEvent('offers', 'offers.resume.after-reload', { runId });
            click = await step(runId, rewardsTabId, 'click', CLICK_FLOW_TIMEOUT_MS, finish);
        }
        if (click == null) return;
        const outcome = click as OfferClickOutcome | null;
        await logEvent('offers', 'offers.click.done', {
            runId,
            d: { clicked: outcome?.clicked ?? 0, planned: outcome?.plan.cards.length ?? 0, skipped: outcome?.plan.skipped.length ?? 0 },
        });

        if (!outcome || outcome.clicked === 0) {
            const skipped = outcome?.plan.skipped.length ?? 0;
            await logEvent('offers', 'offers.no-cards', { runId, d: { skipped } });
            await finish({
                status: 'not-needed',
                reason: skipped > 0
                    ? `没有可点击的活动（已跳过 ${skipped} 张：${skipSummary(outcome?.plan.skipped ?? [])}）`
                    : '页面上没有活动卡片',
            });
            return;
        }

        // 点击已结束：剩下的等待是停留 + 刷新 + 核对，期限往后推。
        await noteOffersDeadline(runId, Date.now() + lingerMs + VERIFY_FLOW_TIMEOUT_MS + OFFERS_WAKE_ALLOWANCE_MS).catch(() => {});
        await logEvent('offers', 'offers.linger.start', { runId, d: { lingerMs } });

        // 停留时间从最后一张卡片点下去那一刻算起；内容脚本报告时已经过去了
        // REPORT_DELAY_MS，这里把它扣掉。等待期间按停止会提前结束。
        if (await waitUnless(Math.max(0, lingerMs - REPORT_DELAY_MS), runId)) {
            await finish({ status: 'cancelled', reason: '已停止' }, { revokeAttempt: true });
            return;
        }
        await closeOpened(opened);

        await waitForLoad(rewardsTabId, true);
        await logEvent('offers', 'offers.verify.reloaded', { runId });
        // 刷新完成，只等内容脚本回报卡片状态。
        await noteOffersDeadline(runId, Date.now() + VERIFY_FLOW_TIMEOUT_MS + OFFERS_WAKE_ALLOWANCE_MS).catch(() => {});
        let verify = await step(runId, rewardsTabId, 'verify', VERIFY_FLOW_TIMEOUT_MS, finish);
        if (verify == null && abortedByNavigation) {
            const back = await waitForEarnReturn(runId, rewardsTabId, finish);
            if (!back) return;
            verify = await step(runId, rewardsTabId, 'verify', VERIFY_FLOW_TIMEOUT_MS, finish);
        }
        if (verify == null) return;
        await finish(resultOf(outcome, verify as OfferVerifyOutcome | null));
    } catch (error) {
        await finish({ status: 'failed', reason: reasonOf(error) });
    }
}

// 与内容脚本的一次往返：发消息并等待对应的结果消息。返回 null 有两种情况：
// 1. abortedByNavigation 被置位——页面在等待期间发生了跳转/刷新，调用方可以
//    等页面回来后重试（点击与核对都是如此）；
// 2. 其他终点（页面被关、轮次停止、超时）——结果已由 finish 写下。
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
            browser.tabs.onUpdated.removeListener(onPageLoading);
            resolve(value);
        };
        const listener = (message: OffersMessage, sender: { tab?: { id?: number } }): void => {
            const expected = stepName === 'click' ? 'offersClicked' : 'offersVerified';
            if (message.runId !== runId || sender.tab?.id !== tabId) return;
            // 点击期间的进度消息：只用来证明内容脚本还活着，并把期限往后推。
            // 它既不是结果，也不结束这一次往返。
            if (message.action === 'offersProgress') {
                const clicked = Number(message.clicked) || 0;
                const total = Number(message.total) || 0;
                void extendOffersDeadline(runId, Date.now() + CLICK_FLOW_TIMEOUT_MS + OFFERS_WAKE_ALLOWANCE_MS);
                if (message.event) {
                    void logEvent('offers', `offers.click.${message.event}`, {
                        runId,
                        d: { clicked, total, title: message.title ?? '', reason: message.reason ?? '' },
                    });
                } else {
                    void logEvent('offers', 'offers.click.progress', { runId, d: { clicked, total } });
                }
                return;
            }
            if (message.action !== expected) return;
            done(message.outcome ?? null);
        };
        // 等结果期间页面发生跳转/刷新（包括点击某张卡片后站点自己跳走）：内容
        // 脚本会随页面销毁、结果永远回不来。解除本次等待并记下跳转去向，把
        // “是否中止”交给调用方——页面回到 /earn 就继续，跳去别处才收尾。
        const onPageLoading = (updatedId: number, changeInfo: { status?: string }, info: { url?: string }): void => {
            if (updatedId !== tabId || changeInfo.status !== 'loading') return;
            abortedByNavigation = true;
            void logEvent('offers', 'offers.page.other-reload', {
                runId,
                d: { step: stepName, url: (info.url ?? '').slice(0, 200) },
            });
            done(null);
        };
        const timer = setTimeout(() => {
            void finish({
                status: 'unconfirmed',
                reason: stepName === 'click' ? 'Rewards 页面未返回点击结果' : '刷新后页面未返回卡片状态',
            }).then(() => done(null));
        }, timeoutMs);
        browser.runtime.onMessage.addListener(listener);
        browser.tabs.onUpdated.addListener(onPageLoading);
        browser.tabs
            .sendMessage(tabId, { action: 'runOffers', runId, step: stepName })
            .catch(() => {
                void finish({ status: 'failed', reason: '未能连接 Rewards 页面' }).then(() => done(null));
            });
    });
}

// 等待跳转的页面回到 /earn。回到后返回 true；跳去了别的地址、或等待期间轮次
// 被停止/替换时，写明原因并返回 false（结果已由 finish 写下）。
async function waitForEarnReturn(
    runId: number,
    tabId: number,
    finish: (result: TaskResult) => Promise<void>
): Promise<boolean> {
    // 页面已经加载回来（地址就是 /earn）：不必等下一次事件。
    const now = await addressOf(tabId);
    if (now.startsWith(OFFERS_URL) && now !== OFFERS_URL) return true;
    return new Promise((resolve) => {
        let settled = false;
        const settle = (value: boolean): void => {
            if (settled) return;
            settled = true;
            browser.tabs.onUpdated.removeListener(listener);
            clearTimeout(giveUp);
            resolve(value);
        };
        const listener = (updatedId: number, changeInfo: { status?: string }, info: { url?: string }): void => {
            if (updatedId !== tabId || changeInfo.status !== 'complete') return;
            // 只按加载完成后的最终地址判定：loading 的中间地址不作数。
            const url = info.url ?? '';
            if (!url.startsWith(OFFERS_URL)) {
                void logEvent('offers', 'offers.navigate.away', { runId, d: { url: url.slice(0, 200) } });
                void finish({
                    status: 'unconfirmed',
                    reason: 'Rewards 页面在点击流程中跳转到了别的地址，中止本轮',
                }).then(() => settle(false));
                return;
            }
            settle(true);
        };
        const giveUp = setTimeout(() => {
            void finish({
                status: 'unconfirmed',
                reason: 'Rewards 页面跳转后迟迟没有回到积分赚取页，中止本轮',
            }).then(() => settle(false));
        }, RETURN_TIMEOUT_MS);
        browser.tabs.onUpdated.addListener(listener);
    });
}

async function addressOf(tabId: number): Promise<string> {
    try {
        const info = await browser.tabs.get(tabId);
        return (info as { url?: string } | undefined)?.url ?? '';
    } catch {
        return '';
    }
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
// revokeAttempt：这一轮并没有把今天的活动做完（被停掉或被打断），把当天的尝试
// 还回去，让下一次自动检查能补跑一次。
export async function finishOffers(runId: number, result: TaskResult, options: { revokeAttempt?: boolean } = {}): Promise<void> {
    const state = await currentRun();
    const tabId = state?.id === runId ? state.offersTabId : undefined;
    if (tabId != null) await browser.tabs.remove(tabId).catch(() => {});
    await recordResult(runId, 'offers', result);
    if (options.revokeAttempt) await revokeAttempt(runId, 'offers', localDateId()).catch(() => {});
    await endRun(runId, 'offers');
    await safeAlarmCall(() => browser.alarms.clear(watchdogName(runId)));
}

// 看门狗的应答：整轮时限到了，本轮还没写出结果，说明后台在等页面或等核对时
// 被回收了。按中断收尾，并把当天尝试还回去。
export async function handleOffersWatch(alarm: { name: string }): Promise<void> {
    if (!isOffersWatchAlarm(alarm.name)) return;
    const runId = parseWatchdog(alarm.name);
    if (runId == null) return;
    const state = await currentRun();
    // 轮次已经结束、或已经换成别的轮次：这条报警是旧的，什么都不做。
    if (!state || state.id !== runId || !state.offers) return;
    await finishOffers(runId, { status: 'unconfirmed', reason: '后台中断，未能确认本轮更多活动' }, { revokeAttempt: true });
}

// alarms.create/clear 在真实浏览器里返回 Promise，测试替身里返回 undefined；
// 两者都不能让一次报警操作把整轮弄崩。
async function safeAlarmCall(call: () => unknown): Promise<void> {
    try {
        await call();
    } catch {
        // 报警建不起来或清不掉时，巡检与轮次期限仍然覆盖这条路径。
    }
}

async function armWatchdog(runId: number, lifetime: number): Promise<void> {
    // 再留一分钟余量，让正常路径先收尾。
    const delayMs = lifetime + OFFERS_WAKE_ALLOWANCE_MS + 60000;
    await safeAlarmCall(() =>
        browser.alarms.create(watchdogName(runId), { delayInMinutes: Math.max(delayMs, 60000) / 60000 })
    );
}

// 点击数不当作完成数：以刷新后卡片是否显示「已完成」为准。
function resultOf(click: OfferClickOutcome, verify: OfferVerifyOutcome | null): TaskResult {
    const names = click.plan.cards.map((card) => card.title);
    const planned = click.plan.cards.length;
    const countNote = planned > click.clicked
        ? `（计划 ${planned} 张，实际点击 ${click.clicked} 张${click.stopReason ? `，中止原因：${stopReasonText(click.stopReason)}` : ''}${click.stoppedAtTitle ? `，停在「${click.stoppedAtTitle}」` : ''}）`
        : '';
    if (!verify) {
        return { status: 'unconfirmed', reason: `已打开 ${click.clicked} 个活动，但未能核对完成状态${countNote}` };
    }
    // 核对时仍显示为可点击（未完成）的卡片，且属于本次点击过的那些。
    const unfinished = verify.unfinished.filter((title) => names.includes(title));
    const done = click.clicked - unfinished.length;
    if (unfinished.length === 0) {
        return {
            status: 'completed',
            reason: `已打开 ${click.clicked} 个活动，全部显示已完成：${names.slice(0, click.clicked).join('、')}${countNote}`,
        };
    }
    return {
        status: 'unconfirmed',
        reason: `已打开 ${click.clicked} 个活动，${done} 个显示已完成；仍未完成：${unfinished.join('、')}（可调长「活动页停留秒数」后重试）${countNote}`,
    };
}

function stopReasonText(reason: NonNullable<OfferClickOutcome['stopReason']>): string {
    switch (reason) {
        case 'stopped':
            return '本轮被停止';
        case 'missing':
            return '页面重排后找不到该卡片';
        case 'detached':
            return '卡片节点已脱离页面';
    }
}

function reasonOf(error: unknown): string {
    if (error instanceof Error && error.message) return error.message;
    return '未能打开 Rewards 页面';
}