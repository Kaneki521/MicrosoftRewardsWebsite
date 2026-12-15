// 「更多活动」在 Rewards「积分赚取」页（/earn）上的执行流程。
//
// 顺序来自用户的要求（2026-12-11）：
//   1. 先找出全部可得分、未完成的活动卡片，记下每张的点击元素；
//   2. 依次点击，每张之间间隔固定时间，点击期间不离开 Rewards 页；
//   3. 最后一张点完后开始计时，时间到了由后台关闭这些卡片打开的标签页。
//
// 点完不等于完成。页面会在稍后把已计分的卡片标成「已完成」，所以结果以刷新后
// 重新读到的卡片状态为准，点击数只作为参考一并写出。
import { findOfferCards, offerSectionRendered } from '@/entrypoints/utils/offerCards';
import { PROBE_ATTRIBUTES, waitForMatch } from '@/entrypoints/utils/waitForMatch';
import { wait } from '@/entrypoints/utils/helpers';

// 页面是异步渲染的；一天没有可点的卡片也是正常结果，所以等待必须有上限。
const OFFER_CARDS_TIMEOUT_MS = 20000;
// 相邻两次点击之间的间隔。
export const OFFER_CLICK_GAP_MS = 2000;
// 点击后给浏览器留出创建标签页的时间；之后的计时由后台负责。
const SETTLE_AFTER_LAST_CLICK_MS = 1500;
// 刷新后等待卡片区域重新出现的时间上限。
const RELOAD_SETTLE_TIMEOUT_MS = 20000;

export interface OfferClickPlan {
    // 可点击的卡片，按页面上的顺序。
    cards: { title: string; points: number | null }[];
    // 因各种原因跳过的卡片。
    skipped: { title: string; reason: string }[];
}

export interface OfferClickOutcome {
    plan: OfferClickPlan;
    clicked: number;
    // 计划中的卡片为什么没有全部点完：被停止、重排后找不到，或节点已脱离页面。
    stopReason?: 'stopped' | 'missing' | 'detached';
    stoppedAtTitle?: string;
}

export interface OfferClickEvent {
    type: 'start' | 'ok' | 'stop';
    title?: string;
    clicked: number;
    total: number;
    reason?: OfferClickOutcome['stopReason'];
}

export interface OfferVerifyOutcome {
    // 刷新后仍显示未完成的卡片标题。
    unfinished: string[];
    // 刷新后显示已完成的卡片数量（含本来就已完成的）。
    completed: number;
    total: number;
}

const SKIP_REASON: Record<string, string> = {
    completed: '已完成',
    'no-reward': '不计分',
    'off-site': '站外链接',
    'no-target': '会在当前页跳转',
    quest: '多任务合集',
    untitled: '无标题推广位',
};

// 把跳过原因汇总成一句人话，写进结果里。用户看到「跳过 5 张」时能知道为什么，
// 不必再去翻页面。
export function skipSummary(skipped: { reason: string }[]): string {
    const counts = new Map<string, number>();
    for (const entry of skipped) {
        const label = SKIP_REASON[entry.reason] ?? entry.reason;
        counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    return [...counts.entries()].map(([label, count]) => `${label} ${count} 张`).join('、');
}

export async function planOfferClicks(stopped: () => Promise<boolean>): Promise<OfferClickPlan | null> {
    const reading = await waitForMatch((): OfferClickPlan | null => {
        if (!offerSectionRendered(document)) return null;
        return describeCards();
    }, OFFER_CARDS_TIMEOUT_MS, document.body, [...PROBE_ATTRIBUTES, 'class']);
    if (await stopped()) return null;
    return reading;
}

// 点击之前先确认本轮还在进行，且卡片仍在页面上；两者任一不成立就停下。
//
// onProgress 每点完一张回调一次。后台靠这条消息判断「流程还活着」：它在等内容
// 脚本回报结果时没有任何事件，MV3 会在 30 秒空闲后回收它——那正是 2026-12-13
// 卡死的另一半原因。进度消息会重置空闲计时。
export async function clickOfferCards(
    stopped: () => Promise<boolean>,
    onProgress?: (clicked: number, total: number) => void,
    onEvent?: (event: OfferClickEvent) => void
): Promise<OfferClickOutcome> {
    const plan = describeCards();
    const targets = findOfferCards(document).cards.map((card) => ({
        title: card.title,
        href: card.anchor.href,
    }));
    const used = new WeakSet<HTMLAnchorElement>();
    let clicked = 0;
    let stopReason: OfferClickOutcome['stopReason'];
    let stoppedAtTitle: string | undefined;

    for (let index = 0; index < plan.cards.length; index += 1) {
        const target = targets[index] ?? { title: plan.cards[index].title, href: '' };
        if (await stopped()) {
            stopReason = 'stopped';
            stoppedAtTitle = target.title;
            onEvent?.({ type: 'stop', title: target.title, clicked, total: plan.cards.length, reason: stopReason });
            break;
        }
        const anchor = locateAnchor(target, used);
        if (!anchor) {
            stopReason = 'missing';
            stoppedAtTitle = target.title;
            onEvent?.({ type: 'stop', title: target.title, clicked, total: plan.cards.length, reason: stopReason });
            break;
        }
        if (!anchor.isConnected) {
            stopReason = 'detached';
            stoppedAtTitle = target.title;
            onEvent?.({ type: 'stop', title: target.title, clicked, total: plan.cards.length, reason: stopReason });
            break;
        }
        onEvent?.({ type: 'start', title: target.title, clicked, total: plan.cards.length });
        anchor.click();
        used.add(anchor);
        clicked += 1;
        onProgress?.(clicked, plan.cards.length);
        onEvent?.({ type: 'ok', title: target.title, clicked, total: plan.cards.length });
        if (index < plan.cards.length - 1) await wait(OFFER_CLICK_GAP_MS);
    }
    if (clicked > 0) await wait(SETTLE_AFTER_LAST_CLICK_MS);
    return { plan, clicked, stopReason, stoppedAtTitle };
}

// 页面重排后按下标取元素会漏点：每次都按「标题 + 链接」重新找还没点过的那一张。
function locateAnchor(
    target: { title: string; href: string },
    used: WeakSet<HTMLAnchorElement>
): HTMLAnchorElement | null {
    const cards = findOfferCards(document).cards;
    for (const card of cards) {
        if (used.has(card.anchor)) continue;
        if (card.title !== target.title) continue;
        if (target.href && card.anchor.href !== target.href) continue;
        return card.anchor;
    }
    return null;
}

// 刷新页面后重新读一遍卡片状态。页面刷新会结束当前脚本，所以这一步由后台在
// 页面重新加载完成后再次调用本脚本完成。
export async function verifyOfferCards(stopped: () => Promise<boolean>): Promise<OfferVerifyOutcome | null> {
    const reading = await waitForMatch((): OfferVerifyOutcome | null => {
        if (!offerSectionRendered(document)) return null;
        const { cards, skipped } = findOfferCards(document);
        return {
            unfinished: cards.map((card) => card.title),
            completed: skipped.filter((entry) => entry.reason === 'completed').length,
            total: cards.length + skipped.length,
        };
    }, RELOAD_SETTLE_TIMEOUT_MS, document.body, [...PROBE_ATTRIBUTES, 'class']);
    if (await stopped()) return null;
    return reading;
}

function describeCards(): OfferClickPlan {
    const { cards, skipped } = findOfferCards(document);
    return {
        cards: cards.map((card) => ({ title: card.title, points: card.points })),
        skipped: skipped.map((entry) => ({ title: entry.title, reason: SKIP_REASON[entry.reason] ?? entry.reason })),
    };
}

// 重新查一遍可点击的元素。点击过程中页面可能重新渲染，之前拿到的节点也许已经
// 被替换，所以每次点击前都按当前文档重新取，而不是一直用第一次找到的节点。
function clickableAnchors(): HTMLAnchorElement[] {
    return findOfferCards(document).cards.map((card) => card.anchor);
}
