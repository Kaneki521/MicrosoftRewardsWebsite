import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { clickOfferCards, planOfferClicks, verifyOfferCards, OFFER_CLICK_GAP_MS } from './offerFlow';

const PUZZLE = 'https://www.bing.com/spotlight/imagepuzzle?form=ML2BF0';
const QUIZ = 'https://www.bing.com/search?q=quiz&form=ML2BF1';

// 点击记录：卡片被点过几次。真实页面上点卡片会新开标签页，这里只关心顺序。
let clicks: string[] = [];

function install(cards: { title: string; href: string; done?: boolean; points?: string }[]): void {
    const markup = cards.map((card) => `
        <a class="rounded-cornerCardDefault" href="${card.href}" target="_blank" data-title="${card.title}">
            <span>${card.title}</span><span>说明</span>${card.points ? `<span>${card.points}</span>` : ''}${card.done ? '<span>已完成</span>' : ''}
        </a>`).join('');
    document.body.innerHTML = `<main>${markup}</main>`;
    for (const anchor of document.querySelectorAll<HTMLAnchorElement>('a.rounded-cornerCardDefault')) {
        anchor.addEventListener('click', () => clicks.push(anchor.dataset.title ?? ''));
    }
}

const notStopped = async () => false;

describe('更多活动的点击流程', () => {
    beforeEach(() => {
        clicks = [];
        vi.useFakeTimers();
    });

    afterEach(() => {
        vi.useRealTimers();
    });

    it('先列出可点的卡片，跳过已完成与不计分的', async () => {
        install([
            { title: '完成此拼图', href: PUZZLE, done: true, points: '5' },
            { title: '周中拼图', href: PUZZLE, points: '+5' },
            { title: '英超指南', href: `${QUIZ}&rnoreward=1` },
        ]);

        const plan = await planOfferClicks(notStopped);

        expect(plan?.cards.map((card) => card.title)).toEqual(['周中拼图']);
        expect(plan?.skipped).toEqual([
            { title: '完成此拼图', reason: '已完成' },
            { title: '英超指南', reason: '不计分' },
        ]);
    });

    it('按顺序逐张点击，每张之间间隔固定时间', async () => {
        install([
            { title: '甲', href: QUIZ, points: '+5' },
            { title: '乙', href: QUIZ, points: '+5' },
            { title: '丙', href: QUIZ, points: '+5' },
        ]);

        const pending = clickOfferCards(notStopped);
        // 第一张立即点，之后每次间隔到点才点下一张。
        await vi.advanceTimersByTimeAsync(0);
        expect(clicks).toEqual(['甲']);
        await vi.advanceTimersByTimeAsync(OFFER_CLICK_GAP_MS);
        expect(clicks).toEqual(['甲', '乙']);
        await vi.advanceTimersByTimeAsync(OFFER_CLICK_GAP_MS);
        expect(clicks).toEqual(['甲', '乙', '丙']);
        // 最后一张之后还有一段固定等待，推进完才会返回。
        await vi.advanceTimersByTimeAsync(3000);

        const outcome = await pending;
        expect(outcome.clicked).toBe(3);
    });

    it('点击期间被打断时不再继续点', async () => {
        install([
            { title: '甲', href: QUIZ, points: '+5' },
            { title: '乙', href: QUIZ, points: '+5' },
        ]);
        let calls = 0;
        const stopAfterFirst = async () => {
            calls += 1;
            return calls > 1;
        };

        const pending = clickOfferCards(stopAfterFirst);
        await vi.advanceTimersByTimeAsync(OFFER_CLICK_GAP_MS);
        await vi.advanceTimersByTimeAsync(3000);
        const outcome = await pending;

        expect(clicks).toEqual(['甲']);
        expect(outcome.clicked).toBe(1);
    });

    it('点击后页面重排也能按标题与链接找到剩余卡片，不会漏点第三张', async () => {
        install([
            { title: '甲', href: QUIZ, points: '+5' },
            { title: '乙', href: QUIZ, points: '+5' },
            { title: '丙', href: QUIZ, points: '+5' },
        ]);
        let rerendered = false;
        document.querySelector('a')!.addEventListener('click', () => {
            if (rerendered) return;
            rerendered = true;
            // 模拟 SPA 重排：整批节点被替换成新的 <a>。
            const parent = document.querySelector('main')!;
            parent.innerHTML = parent.innerHTML;
            for (const anchor of document.querySelectorAll<HTMLAnchorElement>('a.rounded-cornerCardDefault')) {
                anchor.addEventListener('click', () => clicks.push(anchor.dataset.title ?? ''));
            }
        });

        const pending = clickOfferCards(notStopped);
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(OFFER_CLICK_GAP_MS * 2 + 3000);
        const outcome = await pending;

        expect(clicks).toEqual(['甲', '乙', '丙']);
        expect(outcome.clicked).toBe(3);
    });

    it('第三张在重排后消失时记下原因，不静默少点一张', async () => {
        install([
            { title: '甲', href: QUIZ, points: '+5' },
            { title: '乙', href: QUIZ, points: '+5' },
            { title: '丙', href: QUIZ, points: '+5' },
        ]);
        document.querySelector('a')!.addEventListener('click', () => {
            document.querySelectorAll('a.rounded-cornerCardDefault')[2]?.remove();
        });

        const pending = clickOfferCards(notStopped);
        await vi.advanceTimersByTimeAsync(0);
        await vi.advanceTimersByTimeAsync(OFFER_CLICK_GAP_MS + 6000);
        const outcome = await pending;

        expect(outcome.clicked).toBe(2);
        expect(outcome.stopReason).toBe('missing');
        expect(outcome.stoppedAtTitle).toBe('丙');
    });

    it('核对时把仍可点击的卡片算作未完成', async () => {
        install([
            { title: '甲', href: QUIZ, points: '+5' },
            { title: '乙', href: QUIZ, points: '+5' },
            { title: '丙', href: QUIZ, done: true, points: '5' },
        ]);

        const result = await verifyOfferCards(notStopped);

        expect(result?.unfinished).toEqual(['甲', '乙']);
        expect(result?.completed).toBe(1);
        expect(result?.total).toBe(3);
    });

    it('页面还没有活动卡片时，等待到上限后返回 null', async () => {
        document.body.innerHTML = '<main><p>加载中</p></main>';

        const pending = planOfferClicks(notStopped);
        await vi.advanceTimersByTimeAsync(20000);
        const plan = await pending;

        expect(plan).toBeNull();
    });
});