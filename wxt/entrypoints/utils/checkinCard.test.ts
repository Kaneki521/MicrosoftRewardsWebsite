import { describe, expect, it } from 'vitest';
import { parseCheckinCard, parseDailySetCard, rewardsCardsRendered, DAILY_SET_CARD_LABEL, CHECKIN_CARD_LABEL } from './checkinCard';

// 2026-12-13 在真实 /earn 页面上抓到的文本，逐字照搬（含空格与标点）。
const CHECKIN_DONE = '必应应用连续打卡 已完成连续打卡 1 天，共 7 天。 完成下一天即可赚取 5 积分。 5 50 第 1 天/共 7 天 签到: 1/1';
const CHECKIN_TODO = '必应应用连续打卡 已完成连续打卡 1 天，共 7 天。 完成下一天即可赚取 5 积分。 5 50 第 1 天/共 7 天 签到: 0/1';
const SEARCH_CARD = '必应搜索连续打卡 已完成连续打卡 3 天，共 7 天。 完成下一天即可赚取 3 积分。 3 100 第 3 天/共 7 天 搜索: 1/1';
const DAILY_SET_CARD = '每日连续打卡活动 已完成连续打卡 6 天，共 7 天。 完成下一天即可赚取 100 积分。 30 100 第 6 天/共 7 天 活动: 3/3';

function page(...cards: string[]): HTMLElement {
    const root = document.createElement('div');
    root.innerHTML = cards
        .map((text) => {
            const [label, ...rest] = text.split(' ');
            return `<button><p class="text-globalBody2Strong">${label}</p><span>${rest.join(' ')}</span></button>`;
        })
        .join('');
    return root;
}

describe('读 /earn 的打卡卡片', () => {
    it('已签到的卡片：签到 1/1，并读出连续天数与第几天', () => {
        const card = parseCheckinCard(page(CHECKIN_DONE));

        expect(card).toMatchObject({ signedToday: true, progress: 1, target: 1, streakDays: 1, dayOf: 1, cycle: 7 });
    });

    it('未签到的卡片：签到 0/1', () => {
        const card = parseCheckinCard(page(CHECKIN_TODO));

        expect(card?.signedToday).toBe(false);
        expect(card?.streakDays).toBe(1);
    });

    it('页面只有搜索卡时不会把签到卡读错', () => {
        const card = parseCheckinCard(page(SEARCH_CARD));

        // 搜索卡的完成度字段是「搜索: 1/1」，不是「签到:」，所以签到卡读不到。
        expect(card).toBeNull();
    });

    it('三张卡同时在页面上时，只读签到那一张', () => {
        const card = parseCheckinCard(page(CHECKIN_DONE, SEARCH_CARD, DAILY_SET_CARD));

        expect(card?.signedToday).toBe(true);
        expect(card?.streakDays).toBe(1);
    });

    it('「已完成连续打卡 N 天」不等于今天已签：只有签到行说了算', () => {
        // 卡片说累计 3 天，但今天签到是 0/1 —— 今天还没签。
        const text = '必应应用连续打卡 已完成连续打卡 3 天，共 7 天。 第 3 天/共 7 天 签到: 0/1';
        const card = parseCheckinCard(page(text));

        expect(card?.streakDays).toBe(3);
        expect(card?.signedToday).toBe(false);
    });

    it('缺「签到」行时返回 null，交给接口判据', () => {
        expect(parseCheckinCard(page('必应应用连续打卡 已完成连续打卡 1 天，共 7 天。'))).toBeNull();
    });

    it('卡片不存在时返回 null', () => {
        expect(parseCheckinCard(document.createElement('div'))).toBeNull();
    });

    it('读日常活动卡：活动 3/3', () => {
        expect(parseDailySetCard(page(DAILY_SET_CARD))).toEqual({ done: 3, total: 3 });
    });

    it('日常活动未做完时如实返回 2/3', () => {
        const text = '每日连续打卡活动 已完成连续打卡 6 天，共 7 天。 活动: 2/3';

        expect(parseDailySetCard(page(text))).toEqual({ done: 2, total: 3 });
    });

    it('日常活动卡不存在时返回 null', () => {
        expect(parseDailySetCard(page(CHECKIN_DONE))).toBeNull();
    });

    it('用标题即可判断卡片区域是否渲染出来', () => {
        expect(rewardsCardsRendered(page(CHECKIN_DONE))).toBe(true);
        expect(rewardsCardsRendered(page(DAILY_SET_CARD))).toBe(true);
        expect(rewardsCardsRendered(page(SEARCH_CARD))).toBe(false);
        expect(CHECKIN_CARD_LABEL).toBe('必应应用连续打卡');
        expect(DAILY_SET_CARD_LABEL).toBe('每日连续打卡活动');
    });
});