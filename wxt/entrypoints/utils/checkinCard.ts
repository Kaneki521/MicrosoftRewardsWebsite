// Rewards「积分赚取」页（/earn）上的两张连续打卡卡片。
//
// 2026-12-13 在真实页面上确认的结构：每张卡片是一个 <button>，按钮内部的文本
// 就是这张卡的全部内容，例如
//
//   必应应用连续打卡
//   已完成连续打卡 1 天，共 7 天。
//   完成下一天即可赚取 5 积分。
//   5
//   50
//   第 1 天/共 7 天
//   签到: 1/1
//
// 为什么值得读它：签到与日常活动的现有判据都压在接口上（签到看响应的 p 与
// /dapi/me 的 streak，日常活动看页面上的「完成标记」）。这张卡是站点自己渲染
// 的状态，既不需要扩展的令牌，也不受 appid 版本影响，是独立的一条证据。
//
// 一个必须避开的陷阱：「已完成连续打卡 N 天」里的「已完成」说的是“累计已打卡
// N 天”，不是“今天已完成”。所以今天签没签只能看「签到: a/b」这一行。

// 签到卡片的标题（用来把这张卡和「必应搜索连续打卡」「每日连续打卡活动」区分开）。
export const CHECKIN_CARD_LABEL = '必应应用连续打卡';
// 日常活动卡片的标题。
export const DAILY_SET_CARD_LABEL = '每日连续打卡活动';

export interface CheckinCard {
    // 今天是否已签到：来自「签到: a/b」，a >= b 即已完成。
    signedToday: boolean;
    // 原始的两个数字，便于日志与结果文案。
    progress: number;
    target: number;
    // 「已完成连续打卡 N 天」里的 N。取不到时为 null。
    streakDays: number | null;
    // 「第 N 天/共 M 天」。取不到时为 null。
    dayOf: number | null;
    cycle: number | null;
}

export interface DailySetCard {
    // 「活动: a/b」里的两个数字。
    done: number;
    total: number;
}

// 页面上的活动卡片区域是否已经渲染出来（区分「还没加载」与「没有这张卡」）。
export function rewardsCardsRendered(root: ParentNode): boolean {
    return findCardText(root, CHECKIN_CARD_LABEL) != null || findCardText(root, DAILY_SET_CARD_LABEL) != null;
}

// 读签到卡。卡片不存在、或「签到: a/b」读不到时返回 null——调用方据此降级到
// 原来的接口判据，而不是把“读不到”当成“没签到”。
export function parseCheckinCard(root: ParentNode): CheckinCard | null {
    const text = findCardText(root, CHECKIN_CARD_LABEL);
    if (text == null) return null;

    const progress = /签到\s*[:：]\s*(\d+)\s*\/\s*(\d+)/.exec(text);
    if (!progress) return null;
    const signed = Number(progress[1]);
    const target = Number(progress[2]);
    if (!Number.isFinite(signed) || !Number.isFinite(target) || target <= 0) return null;

    const streak = /已完成连续打卡\s*(\d+)\s*天/.exec(text);
    const day = /第\s*(\d+)\s*天\s*\/\s*共\s*(\d+)\s*天/.exec(text);

    return {
        signedToday: signed >= target,
        progress: signed,
        target,
        streakDays: streak ? Number(streak[1]) : null,
        dayOf: day ? Number(day[1]) : null,
        cycle: day ? Number(day[2]) : null,
    };
}

// 读日常活动卡：「活动: a/b」。日常活动任务（点击三张卡片）到底做完没有，这里是
// 站点给出的确定答案，比“页面上有没有完成标记”可靠。
export function parseDailySetCard(root: ParentNode): DailySetCard | null {
    const text = findCardText(root, DAILY_SET_CARD_LABEL);
    if (text == null) return null;

    const progress = /活动\s*[:：]\s*(\d+)\s*\/\s*(\d+)/.exec(text);
    if (!progress) return null;
    const done = Number(progress[1]);
    const total = Number(progress[2]);
    if (!Number.isFinite(done) || !Number.isFinite(total) || total <= 0) return null;
    return { done, total };
}

// 找到标题为 label 的那张卡片，返回卡片自身的文本。
//
// 卡片是一个 <button>，标题是卡片里的一个 <p>。这里不按 class 或层级找：那些是
// Tailwind 生成的，改版即失效。做法是先找带这个标题的元素，再向上找到最近的
// <button>——整卡文本都在它里面。
function findCardText(root: ParentNode, label: string): string | null {
    const labels = root.querySelectorAll<HTMLElement>('p, span, div');
    for (const element of labels) {
        // 只看“自己就写着这个标题”的元素，避免匹配外层容器（它包含整页文本）。
        const own = (element.textContent ?? '').replace(/\s+/g, ' ').trim();
        if (own !== label) continue;

        let card: HTMLElement | null = element;
        while (card && card.tagName !== 'BUTTON') card = card.parentElement;
        const holder = card ?? element.parentElement;
        if (!holder) continue;
        const text = (holder.innerText ?? holder.textContent ?? '').replace(/\s+/g, ' ').trim();
        if (text) return text;
    }
    return null;
}