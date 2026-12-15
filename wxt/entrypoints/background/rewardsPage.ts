// 用 /earn 页面作为判据来源的会话。
//
// 为什么要开这个页面：签到与日常活动原来的判据都压在接口上（签到看响应 p 与
// /dapi/me 的 streak，日常活动看页面上的「完成标记」）。/earn 上那两张连续打卡
// 卡片是站点自己渲染的状态，既不依赖扩展的令牌，也不受 appid 版本影响。
//
// 开页策略（尽量不打扰）：
// - 本轮已经有 /earn 页面（「更多活动」的页）就直接复用，不新开；
// - 否则开一个，用完就关；
// - 只关自己开的页，用户原有的页面一律不动。
import { browser } from 'wxt/browser';
import { currentRun } from './taskRun';
import { resolveWindowId, withWindowId } from './tabWindow';
import { OFFERS_URL } from './offersRunner';
import { logEvent } from '@/entrypoints/utils/debugLog';
import type { CheckinCard, DailySetCard } from '@/entrypoints/utils/checkinCard';

// 一次读取最多等多久。页面是 SPA，卡片异步渲染；超时就返回 null 交给调用方降级。
const PROBE_TIMEOUT_MS = 20000;
const LOAD_TIMEOUT_MS = 30000;

export interface CardProbe {
    checkin: CheckinCard | null;
    dailySet: DailySetCard | null;
}

export interface RewardsPageSession {
    tabId: number;
    // 这个页面是本会话开的：收尾时要关掉。复用的页面为 false。
    owned: boolean;
}

interface ProbedMessage {
    action?: string;
    runId?: number;
    checkin?: CheckinCard | null;
    dailySet?: DailySetCard | null;
}

type PageOwner = 'checkin' | 'offers' | 'daily' | 'claim';

// 拿一个可读的 /earn 页面。fail 时返回 null：调用方必须能退回到接口判据。
export async function openRewardsPage(
    runId: number,
    windowId?: number,
    owner: PageOwner = 'checkin'
): Promise<RewardsPageSession | null> {
    const run = await currentRun();
    if (run?.id !== runId) return null;

    // 页面只能由当前阶段的任务占用。顺序队列正常情况下天然满足；这里再守一道，
    // 防止任务收尾与下一阶段启动的边界上出现并发刷新同一个页面。
    if (run.activeKinds && !run.activeKinds.includes(owner)) {
        await logEvent('task', 'cards.page.busy', {
            runId,
            d: { owner, active: run.activeKinds.join('+') },
        });
        return null;
    }

    // 只在「更多活动」自己当前占用这个页面时复用它；其它阶段一律自己开一个，
    // 用完即关，避免任何一个任务刷新另一个任务正在用的页面。
    const existing = run.offersTabId;
    if (run.activeKinds?.includes('offers') && existing != null && (await browser.tabs.get(existing).catch(() => null))) {
        return { tabId: existing, owned: false };
    }

    try {
        const tab = await browser.tabs.create(
            withWindowId({ url: OFFERS_URL, active: false }, await resolveWindowId(windowId))
        );
        const tabId = tab.id!;
        await logEvent('task', 'cards.page.opened', { runId, d: { tabId } });
        return { tabId, owned: true };
    } catch {
        // 没有窗口（冷启动）或创建被拒：不读页面，退回接口判据。
        return null;
    }
}

// 读一次卡片。reload=true 时先刷新，用于提交后复核（页面上的是服务端状态，
// 不刷新就看不到刚发生的签到）。
export async function probeCards(runId: number, session: RewardsPageSession, options: { reload?: boolean } = {}): Promise<CardProbe | null> {
    if (options.reload) {
        const reloaded = await waitForLoad(session.tabId, true);
        if (!reloaded) return null;
    } else {
        await waitForLoad(session.tabId, false);
    }

    return new Promise<CardProbe | null>((resolve) => {
        let settled = false;
        const done = (value: CardProbe | null): void => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            browser.runtime.onMessage.removeListener(listener);
            resolve(value);
        };
        const listener = (message: ProbedMessage, sender: { tab?: { id?: number } }): void => {
            if (message.action !== 'probedCards') return;
            if (message.runId !== runId || sender.tab?.id !== session.tabId) return;
            done({ checkin: message.checkin ?? null, dailySet: message.dailySet ?? null });
        };
        const timer = setTimeout(() => done(null), PROBE_TIMEOUT_MS);
        browser.runtime.onMessage.addListener(listener);
        browser.tabs.sendMessage(session.tabId, { action: 'probeCards', runId }).catch(() => done(null));
    });
}

// 收尾：只关本会话自己开的页面。复用的页面留给它的主人。
export async function closeRewardsPage(session: RewardsPageSession | null): Promise<void> {
    if (!session || !session.owned) return;
    await browser.tabs.remove(session.tabId).catch(() => {});
}

// 等页面加载完成。reload=true 时先刷新。超时按“加载完了”处理：之后读不到卡片
// 会由读取阶段的超时兜住，不至于一直挂着。
function waitForLoad(tabId: number, reload: boolean): Promise<boolean> {
    return new Promise((resolve) => {
        let settled = false;
        const done = (): void => {
            if (settled) return;
            settled = true;
            browser.tabs.onUpdated.removeListener(listener);
            clearTimeout(giveUp);
            // 页面在 complete 之后还要一会儿才渲染出卡片。
            setTimeout(() => resolve(true), 500);
        };
        const listener = (updatedId: number, changeInfo: { status?: string }): void => {
            if (updatedId === tabId && changeInfo.status === 'complete') done();
        };
        browser.tabs.onUpdated.addListener(listener);
        const giveUp = setTimeout(done, LOAD_TIMEOUT_MS);
        if (reload) browser.tabs.reload(tabId).catch(() => done());
    });
}