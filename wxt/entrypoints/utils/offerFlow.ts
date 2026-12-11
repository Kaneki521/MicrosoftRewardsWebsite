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
};

export async function planOfferClicks(stopped: () => Promise<boolean>): Promise<OfferClickPlan | null> {
    const reading = await waitForMatch((): OfferClickPlan | null => {
        if (!offerSectionRendered(document)) return null;
        return describeCards();
    }, OFFER_CARDS_TIMEOUT_MS, document.body, [...PROBE_ATTRIBUTES, 'class']);
    if (await stopped()) return null;
    return reading;
}

// 点击之前先确认本轮还在进行，且卡片仍在页面上；两者任一不成立就停下。
export async function clickOfferCards(stopped: () => Promise<boolean>): Promise<OfferClickOutcome> {
    const plan = describeCards();
    let clicked = 0;
    for (let index = 0; index < plan.cards.length; index += 1) {
        if (await stopped()) break;
        const anchor = clickableAnchors()[index];
        if (!anchor || !anchor.isConnected) break;
        anchor.click();
        clicked += 1;
        if (index < plan.cards.length - 1) await wait(OFFER_CLICK_GAP_MS);
    }
    if (clicked > 0) await wait(SETTLE_AFTER_LAST_CLICK_MS);
    return { plan, clicked };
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
