// Rewards「积分赚取」页（/earn）上「日常任务」一栏的活动卡片。
//
// 2026-12-11 在真实页面上确认的结构：每张卡片是一个 <a>，class 含
// `rounded-cornerCardDefault`（普通导航链接没有这个 class）。卡片的可访问名称
// 把标题、说明、分值和完成状态连在一起，例如
//   「周中拼图 周中拼图 你是否能够完成这个拼图？ +5」
//   「完成此拼图 完成此拼图 排列图块以显示图像 5 已完成」
//
// 哪些卡片值得点，来自同一次实测：
// - 显示「已完成」的不点，点了也不会再加分；
// - 链接带 `rnoreward=1` 的不点（如「您的英超12月指南」），服务端明确不给分；
// - 跳出 Bing 站点的不点（如微软商城卡片），打开它会把登录状态带到别的站点；
// - 其余卡片打开后停留一段时间即计分，不需要把页面里的小游戏做完。
//
// 两张卡片可以指向同一个地址而完成状态不同（「完成此拼图」与「周中拼图」
// 都是 imagepuzzle），所以卡片只能按自身来认，不能按跳转地址去重。

const CARD_CLASS = 'rounded-cornerCardDefault';

export interface OfferCard {
    // 点击用的元素。调用方点它，而不是按位置重新查找。
    anchor: HTMLAnchorElement;
    // 卡片标题，写进结果里让用户认出是哪一张。
    title: string;
    // 卡片上标的分值；没有标分值的卡片为 null。
    points: number | null;
}

export type OfferCardSkip = 'completed' | 'no-reward' | 'off-site' | 'no-target' | 'quest' | 'untitled';

// 一张卡片被判为不该点的理由，按检查顺序返回；返回 null 表示可以点。
export function offerCardSkip(anchor: HTMLAnchorElement): OfferCardSkip | null {
    const name = accessibleName(anchor);
    // 完成状态是名称末尾的状态词。只认末尾，避免把标题里碰巧带「完成」二字的
    // 卡片（如「完成此拼图」）当成已完成。
    if (/(^|\s)已完成$/.test(name)) return 'completed';
    // 没有标题的卡片是推广位（如「每日福利，奖励升级」里的几张），既看不出分值
    // 也无从判断是否计分。
    if (!name.trim()) return 'untitled';
    // 点击会在当前页跳转的卡片一律不点：那会把 Rewards 页导航走，正在点击的
    // 内容脚本当场被销毁，后台再也收不到结果（2026-12-13 卡死的直接原因）。
    const target = anchor.getAttribute('target');
    if (target == null || target.trim() === '' || target.trim() === '_self') return 'no-target';

    let url: URL;
    try {
        url = new URL(anchor.href);
    } catch {
        return 'off-site';
    }
    // 大小写不敏感：Bing 的跟踪参数两种写法都用过。
    if ([...url.searchParams.keys()].some((key) => key.toLowerCase() === 'rnoreward')) return 'no-reward';
    if (!isBingHost(url.hostname)) return 'off-site';
    // quest 是「多个子任务」的合集页，要真的把子任务做完才计分，不属于打开就
    // 得分的活动；它的卡片同时也没有 target，这里是第二道保险。
    if (/\/earn\/quest\//i.test(url.pathname)) return 'quest';
    return null;
}

export function findOfferCards(root: ParentNode): { cards: OfferCard[]; skipped: { title: string; reason: OfferCardSkip }[] } {
    const cards: OfferCard[] = [];
    const skipped: { title: string; reason: OfferCardSkip }[] = [];
    // class 含目标串即可，不要求顺序：卡片上还挂着一长串布局用的 class。
    for (const anchor of root.querySelectorAll<HTMLAnchorElement>('a[class*="rounded-cornerCardDefault"]')) {
        const parsed = parseCard(anchor);
        const reason = offerCardSkip(anchor);
        if (reason == null) cards.push({ anchor, title: parsed.title, points: parsed.points });
        else skipped.push({ title: parsed.title, reason });
    }
    return { cards, skipped };
}

// 页面上是否已经渲染出活动卡片所在的区域。用于区分「还没有可点的卡片」和
// 「页面还没加载完」：后者要再等，前者可以直接收尾。
export function offerSectionRendered(root: ParentNode): boolean {
    return root.querySelector('a[class*="rounded-cornerCardDefault"]') != null;
}

function isBingHost(hostname: string): boolean {
    const host = hostname.toLowerCase();
    return host === 'bing.com' || host.endsWith('.bing.com');
}

// 可访问名称在真实页面上的形式是「标题 说明 分值 状态」。textContent 会把相邻
// 元素直接粘在一起（「图像5已完成」），所以这里按文字节点拼接并在中间补空格，
// 与页面上读到的写法一致。
function accessibleName(anchor: HTMLAnchorElement): string {
    const walker = anchor.ownerDocument.createTreeWalker(anchor, NodeFilter.SHOW_TEXT);
    const parts: string[] = [];
    let node = walker.nextNode();
    while (node) {
        const text = (node.textContent ?? '').replace(/\s+/g, ' ').trim();
        if (text) parts.push(text);
        node = walker.nextNode();
    }
    return parts.join(' ');
}

function parseCard(anchor: HTMLAnchorElement): { title: string; points: number | null } {
    const name = accessibleName(anchor);
    // 完成状态与分值都写在名称末尾，形如「… +5」「… 5 已完成」「… 10」。
    // 先把它们从末尾摘掉，剩下的开头就是标题。
    const state = /(?:(\+?\d+)\s*)?(已完成)?\s*$/.exec(name);
    let rest = name;
    let points: number | null = null;
    if (state) {
        rest = name.slice(0, state.index).trim();
        if (state[1]) {
            const value = Number(state[1]);
            points = Number.isFinite(value) ? value : null;
        }
    }
    return { title: titleOf(anchor, rest) || name.slice(0, 20), points };
}

// 标题：优先取卡片里第一个带文字的元素（真实页面上的标题是一个独立元素），
// 取不到时退回名称的第一个片段。卡片开头的图片如果用标题作替代文本，它没有
// 文字内容，不会被这里的「带文字的元素」选中，所以不会把标题读成图片说明。
function titleOf(anchor: HTMLAnchorElement, fallback: string): string {
    const walker = anchor.ownerDocument.createTreeWalker(anchor, NodeFilter.SHOW_TEXT);
    let node = walker.nextNode();
    while (node) {
        const text = (node.textContent ?? '').replace(/\s+/g, ' ').trim();
        if (text) return text;
        node = walker.nextNode();
    }
    return fallback.split(/\s+/)[0] ?? '';
}