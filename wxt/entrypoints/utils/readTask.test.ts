import { describe, expect, it } from 'vitest';
import {
    READ_MAX_SUBMISSIONS,
    READ_REDIRECT_URI,
    buildReadAuthUrl,
    extractAuthCode,
    hasReadCredentials,
    isReadAlarm,
    isReadStartAlarm,
    nextReadDelayMs,
    normalizedProgress,
    parseReadAlarm,
    parseReadStartAlarm,
    promotionCountOf,
    readAlarmName,
    readOffersFromMe,
    readStartAlarmName,
    readTargetFor,
    readTaskFromMe,
    dateIdOfRewardsStamp,
    streakLastCheckinFromMe,
} from '@/entrypoints/utils/readTask';

describe('buildReadAuthUrl', () => {
    it('按原脚本的参数打开 desktop 授权流程', () => {
        const url = new URL(buildReadAuthUrl());
        expect(url.origin).toBe('https://login.live.com');
        expect(url.pathname).toBe('/oauth20_authorize.srf');
        expect(url.searchParams.get('client_id')).toBe('0000000040170455');
        expect(url.searchParams.get('response_type')).toBe('code');
        expect(url.searchParams.get('redirect_uri')).toBe(READ_REDIRECT_URI);
        expect(url.searchParams.get('scope')).toBe('service::prod.rewardsplatform.microsoft.com::MBI_SSL');
    });
});

describe('extractAuthCode', () => {
    it('从完整回调地址里取 code', () => {
        expect(extractAuthCode('https://login.live.com/oauth20_desktop.srf?code=M.abc123&lc=2052')).toBe('M.abc123');
    });

    it('兼容只有查询片段和直接粘贴的 code', () => {
        expect(extractAuthCode('?code=ABC%2B123')).toBe('ABC+123');
        expect(extractAuthCode('M.C125_BAY.2.U.xyz')).toBe('M.C125_BAY.2.U.xyz');
    });

    it('无法识别的 URL 不返回内容', () => {
        expect(extractAuthCode('https://example.com/callback')).toBe('');
        expect(extractAuthCode('   ')).toBe('');
    });
});

describe('readTargetFor', () => {
    it('不超过单轮 11 次，并以服务端上限为准', () => {
        expect(readTargetFor(30)).toBe(READ_MAX_SUBMISSIONS);
        expect(readTargetFor(3)).toBe(3);
    });

    it('上限缺失时返回 0，交由调用方判为不可执行', () => {
        expect(readTargetFor(0)).toBe(0);
        expect(readTargetFor(Number.NaN)).toBe(0);
    });
});

describe('readTaskFromMe', () => {
    it('从 promotions 里找到阅读 offer 的进度', () => {
        const payload = {
            response: {
                promotions: [
                    { attributes: { offerid: 'other', progress: 1, max: 2 } },
                    { attributes: { offerid: 'ENUS_readarticle3_30points', progress: '4', max: 11 } },
                ],
            },
        };
        expect(readTaskFromMe(payload)).toEqual({ progress: 4, max: 11 });
    });

    it('同一个 offerid 出现多条时仍只取第一条，但全部都留在快照里', () => {
        // 判定用第一条，所以“第一条是跨日残留的满值”会让整轮跳过；快照要能
        // 看清到底有几条、各条是多少，否则这类跳过无从排查。
        const payload = {
            response: {
                promotions: [
                    { attributes: { offerid: 'ENUS_readarticle3_30points', progress: 30, max: 30, title: '阅读' } },
                    { attributes: { offerid: 'ENUS_readarticle3_30points', progress: 6, max: 30 } },
                    { attributes: { offerid: 'other', progress: 1, max: 2 } },
                ],
            },
        };
        const offers = readOffersFromMe(payload);
        expect(offers).toHaveLength(2);
        expect(offers[0]).toMatchObject({ progress: 30, max: 30 });
        expect(offers[1]).toMatchObject({ progress: 6, max: 30 });
        expect(offers[0]?.attributes.title).toBe('阅读');
        expect(promotionCountOf(payload)).toBe(3);
        expect(readTaskFromMe(payload)).toEqual({ progress: 30, max: 30 });
    });

    it('属性只保留标量，长文本截断', () => {
        const payload = {
            response: {
                promotions: [{
                    attributes: {
                        offerid: 'ENUS_readarticle3_30points',
                        progress: 1,
                        max: 30,
                        nested: { secret: 'x' },
                        long: 'a'.repeat(500),
                        ok: true,
                    },
                }],
            },
        };
        const [entry] = readOffersFromMe(payload);
        expect(entry?.attributes).not.toHaveProperty('nested');
        expect((entry?.attributes.long as string)).toHaveLength(200);
        expect(entry?.attributes.ok).toBe(true);
    });

    it('没有该 offer 或结构不认识时返回 null', () => {
        expect(readTaskFromMe({ response: { promotions: [] } })).toBeNull();
        expect(readTaskFromMe({ response: {} })).toBeNull();
        expect(readTaskFromMe(null)).toBeNull();
        expect(readOffersFromMe(null)).toEqual([]);
    });
});

describe('normalizedProgress', () => {
    it('旧记录缺 credited/noCredit/balance 时补 0，判定不会读到 undefined', () => {
        const old = {
            runId: 7,
            max: 30,
            target: 11,
            submitted: 0,
            claimed: 0,
            isReading: false,
        };
        expect(normalizedProgress(old as never)).toMatchObject({ credited: 0, noCredit: 0, balance: 0, max: 30 });
        expect(normalizedProgress(null)).toBeNull();
    });
});

describe('签到时间戳', () => {
    it('把 App 的日期写法转成本地日历日 id', () => {
        expect(dateIdOfRewardsStamp('2026/12/7 10:26:19')).toBe('2026-12-07');
        expect(dateIdOfRewardsStamp('2026/1/1 0:00:00')).toBe('2026-01-01');
        expect(dateIdOfRewardsStamp('0001/1/1 8:00:00')).toBe('0001-01-01');
    });

    it('认不出的写法返回 null，不能当成今天', () => {
        expect(dateIdOfRewardsStamp('')).toBeNull();
        expect(dateIdOfRewardsStamp('2026-12-07')).toBeNull();
        expect(dateIdOfRewardsStamp(undefined)).toBeNull();
        expect(dateIdOfRewardsStamp('2026/13/1')).toBeNull();
    });

    it('从 /dapi/me 里取 streak 的最近签到日期', () => {
        const payload = {
            response: {
                promotions: [
                    { attributes: { offerid: 'ENUS_readarticle3_30points', progress: 30, max: 30 } },
                    { attributes: { type: 'streak', activity_progress: 24, last_updated: '2026/12/7 8:26:30' } },
                ],
            },
        };
        expect(streakLastCheckinFromMe(payload)).toBe('2026-12-07');
        expect(streakLastCheckinFromMe({ response: { promotions: [] } })).toBeNull();
        expect(streakLastCheckinFromMe(null)).toBeNull();
    });
});

describe('报警名', () => {
    it('带轮次与步骤，并能只认领自己的报警', () => {
        const name = readAlarmName(7, 2);
        expect(name).toBe('readActivity:7:2');
        expect(isReadAlarm(name)).toBe(true);
        expect(isReadAlarm('openTabAlarm:7:2')).toBe(false);
        expect(parseReadAlarm(name)).toEqual({ runId: 7, step: 2 });
        expect(parseReadAlarm('readActivity')).toBeNull();
    });
});

describe('起跑报警名', () => {
    it('只认自己的轮次，不与提交步骤报警混淆', () => {
        const name = readStartAlarmName(7);
        expect(name).toBe('readStart:7');
        expect(isReadStartAlarm(name)).toBe(true);
        expect(isReadStartAlarm('readActivity:7:1')).toBe(false);
        expect(parseReadStartAlarm(name)).toEqual({ runId: 7 });
        expect(parseReadStartAlarm('readStart')).toBeNull();
        expect(isReadAlarm(name)).toBe(false);
    });
});

describe('nextReadDelayMs', () => {
    it('间隔落在原脚本的 15–20 秒之内', () => {
        expect(nextReadDelayMs(() => 0)).toBe(15000);
        expect(nextReadDelayMs(() => 0.999999)).toBe(20000);
    });
});

describe('hasReadCredentials', () => {
    it('只有 access token 不算可续期', () => {
        expect(hasReadCredentials({ accessToken: 'x' })).toBe(false);
        expect(hasReadCredentials({ refreshToken: 'r' })).toBe(true);
        expect(hasReadCredentials({ code: 'c' })).toBe(true);
        expect(hasReadCredentials(null)).toBe(false);
    });
});
