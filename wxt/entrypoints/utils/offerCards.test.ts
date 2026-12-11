import { describe, expect, it } from 'vitest';
import { findOfferCards, offerCardSkip, offerSectionRendered } from './offerCards';

// 真实页面（2026-12-11）上的卡片形状：一个 <a>，class 含 rounded-cornerCardDefault，
// 名称里依次是标题、说明、分值和（完成时的）「已完成」。
function card(html: string, href: string): HTMLAnchorElement {
    const holder = document.createElement('div');
    holder.innerHTML = `<a class="group/ctrl rounded-cornerCardDefault outline-0" href="${href}">${html}</a>`;
    return holder.querySelector('a')!;
}

function doc(...cards: HTMLAnchorElement[]): HTMLElement {
    const root = document.createElement('div');
    for (const anchor of cards) root.appendChild(anchor);
    return root;
}

const PUZZLE_URL = 'https://www.bing.com/spotlight/imagepuzzle?form=ML2BF0&OCID=ML2BF0';
const SEARCH_URL = 'https://www.bing.com/search?q=test&form=ML2BF1';

describe('找活动卡片', () => {
    it('可点的卡片带标题与分值', () => {
        const anchor = card('<img alt="周中拼图"><span>周中拼图</span><span>你是否能够完成这个拼图？</span><span>+5</span>', PUZZLE_URL);

        const skip = offerCardSkip(anchor);
        const found = findOfferCards(doc(anchor));

        expect(skip).toBeNull();
        expect(found.cards).toHaveLength(1);
        expect(found.cards[0].title).toBe('周中拼图');
        expect(found.cards[0].points).toBe(5);
    });

    it('显示「已完成」的卡片被跳过', () => {
        const anchor = card('<span>完成此拼图</span><span>排列图块以显示图像</span><span>5</span><span>已完成</span>', PUZZLE_URL);

        expect(offerCardSkip(anchor)).toBe('completed');
        const found = findOfferCards(doc(anchor));
        expect(found.cards).toHaveLength(0);
        expect(found.skipped).toEqual([{ title: '完成此拼图', reason: 'completed' }]);
    });

    it('标题里带「完成」二字不等于已完成', () => {
        // 「完成此拼图」的标题本身含有「完成」，只有末尾的状态词才算数。
        const anchor = card('<span>完成此拼图</span><span>说明</span><span>5</span>', PUZZLE_URL);

        expect(offerCardSkip(anchor)).toBeNull();
    });

    it('带 rnoreward 参数的卡片不计分', () => {
        const anchor = card('<span>您的英超12月指南</span><span>查找赛程</span>', `${SEARCH_URL}&rnoreward=1`);

        expect(offerCardSkip(anchor)).toBe('no-reward');
    });

    it('rnoreward 大小写都认', () => {
        const anchor = card('<span>某活动</span>', `${SEARCH_URL}&RNOREWARD=1`);

        expect(offerCardSkip(anchor)).toBe('no-reward');
    });

    it('跳出 Bing 的卡片被跳过', () => {
        const anchor = card('<span>微软商城</span><span>Surface</span>', 'https://www.microsoftstore.com.cn/surface/surface-laptop-ultra');

        expect(offerCardSkip(anchor)).toBe('off-site');
    });

    it('cn.bing.com 与 bing.com 都算站内', () => {
        expect(offerCardSkip(card('<span>活动</span>', 'https://cn.bing.com/search?q=a'))).toBeNull();
        expect(offerCardSkip(card('<span>活动</span>', 'https://bing.com/search?q=a'))).toBeNull();
    });

    it('没有卡片时不报错，并说明区域还没渲染', () => {
        const empty = document.createElement('div');

        expect(findOfferCards(empty)).toEqual({ cards: [], skipped: [] });
        expect(offerSectionRendered(empty)).toBe(false);
    });

    it('普通导航链接不算活动卡片', () => {
        const holder = document.createElement('div');
        holder.innerHTML = '<a href="https://rewards.bing.com/redeem"><span>兑换</span></a>';

        expect(findOfferCards(holder).cards).toHaveLength(0);
        expect(offerSectionRendered(holder)).toBe(false);
    });
});