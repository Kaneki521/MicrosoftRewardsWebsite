// 每日签到的执行器。
//
// 签到与阅读走同一个 Rewards 移动端接口：POST /dapi/me/activities，
// 只是 type=103（阅读是 101）。抓包确认每次成功的返回里 activity.p 就是本次
// 到账分数，balance 是提交后的账号总分。
//
// 两条实测教训（2026-12-07）：
// 1. p=0 不等于「今天已经签到过」——旧客户端版本号提交时服务端照样返回 200、
//    p=0、一分不加，连续天数却 +1。所以 p=0 时必须再读 streak 才能下结论。
// 2. Gamification_Sapphire_DailyCheckIn 这条 offer 的 progress/complete/
//    last_updated 永远不变；唯一会更新的是 streak 记录的 last_updated。

import { getStorageItem, setStorageItem } from '@/entrypoints/hooks/useStorage';
import { StorageValues } from '@/entrypoints/enums/storageValues';
import { localDateId } from '@/entrypoints/utils/localDate';
import { CHECKIN_MAX_ATTEMPTS, hasReadCredentials } from '@/entrypoints/utils/readTask';
import type { TaskResult } from '@/entrypoints/utils/runState';
import { getReadAuth, getStreakLastCheckin, submitCheckin, type ReadSubmitResult } from './readApi';
import { closeRewardsPage, openRewardsPage, probeCards, type CardProbe, type RewardsPageSession } from './rewardsPage';
import { logEvent } from '@/entrypoints/utils/debugLog';
import { currentRun, endRun, recordResult, revokeAttempt } from './taskRun';

export const CHECKIN_STATE_KEY = 'checkinState';

// 两次尝试之间的间隔。签到是一次请求，失败多是网络抖动，等一下再试比立刻重发稳。
const CHECKIN_RETRY_DELAY_MS = 5000;

// 最近一次签到尝试的结果。date 是本地日历日：换日之后旧记录自然失效。
export interface CheckinState {
    date: string;
    attempts: number;
    points: number;
    // 当天是否已经签到成功。只有「真的到账」或「streak 确认今天已签」才置 true。
    done: boolean;
}

type FinishResult = Pick<TaskResult, 'status' | 'reason'> & {
    status: 'completed' | 'not-needed' | 'failed' | 'unconfirmed' | 'cancelled';
};

export interface StartCheckinOptions {
    // 弹窗里的强制重试：忽略本地「今天已签」与次数上限，直接再提交一次。
    force?: boolean;
}

async function readState(): Promise<CheckinState | null> {
    const state = await getStorageItem<CheckinState>(CHECKIN_STATE_KEY, StorageValues.LOCAL);
    if (state == null || typeof state !== 'object') return null;
    return {
        date: typeof state.date === 'string' ? state.date : '',
        attempts: Number.isFinite(Number(state.attempts)) ? Math.max(0, Math.trunc(Number(state.attempts))) : 0,
        points: Number.isFinite(Number(state.points)) ? Math.max(0, Math.trunc(Number(state.points))) : 0,
        done: state.done === true,
    };
}

async function writeState(state: CheckinState): Promise<void> {
    await setStorageItem(CHECKIN_STATE_KEY, state, StorageValues.LOCAL);
}

async function readRunLive(runId: number): Promise<boolean> {
    const run = await currentRun();
    return run?.id === runId && run.phase === 'running' && Boolean(run.checkin);
}

// 本轮签到收尾：结果与本轮标记一起更新。
export async function finishCheckin(runId: number, result: FinishResult): Promise<void> {
    let settled = false;
    try {
        await recordResult(runId, 'checkin', result);
        settled = true;
    } finally {
        if (settled) await endRun(runId, 'checkin');
    }
}

// 服务端是否已经记下今天的签到。读失败按「不知道」处理，交给后面的分支。
async function streakSaysToday(today: string): Promise<boolean | null> {
    try {
        const last = await getStreakLastCheckin();
        if (last == null) return null;
        return last === today;
    } catch {
        return null;
    }
}

export async function startCheckin(runId: number, options: StartCheckinOptions = {}): Promise<void> {
    try {
        if (!(await readRunLive(runId))) return;

        const auth = await getReadAuth();
        if (!hasReadCredentials(auth)) {
            await finishCheckin(runId, { status: 'failed', reason: '每日签到未授权，请在扩展设置中完成授权' });
            return;
        }

        const today = localDateId();
        const state = await readState();
        const sameDay = state?.date === today;

        if (!options.force && sameDay && state.done) {
            await finishCheckin(runId, {
                status: 'not-needed',
                reason: state.points > 0 ? `今天已签到（+${state.points} 分），无需重复` : '今天已经签到过了',
            });
            return;
        }

        // 本地记录可能因为清理、换设备而缺失，再问一次服务端的 streak：
        // 它记的是「最近一次签到的日期」，今天已签就不用白提交。
        if (!options.force && !(sameDay && state.done)) {
            const signedToday = await streakSaysToday(today);
            if (signedToday === true) {
                await writeState({ date: today, attempts: sameDay ? state.attempts : 0, points: sameDay ? state.points : 0, done: true });
                await finishCheckin(runId, { status: 'not-needed', reason: '服务端显示今天已经签到过了' });
                return;
            }
        }

        // 页面证据：/earn 上的「必应应用连续打卡」卡片写着点击数（签到: a/b）。
        // 它不依赖令牌与 appid 版本，今天已签时连请求都不用发。读不到就返回
        // null，走下面原来的接口流程。
        const page = options.force ? null : await openRewardsPage(runId);
        let pageBefore: CardProbe | null = null;
        try {
            pageBefore = page ? await probeCards(runId, page) : null;
            const card = pageBefore?.checkin ?? null;
            if (card) {
                await logEvent('task', 'checkin.page.before', {
                    runId,
                    d: { signedToday: card.signedToday, streakDays: card.streakDays ?? -1, progress: card.progress, target: card.target },
                });
                if (card.signedToday) {
                    await writeState({ date: today, attempts: sameDay ? state.attempts : 0, points: sameDay ? state.points : 0, done: true });
                    await finishCheckin(runId, {
                        status: 'not-needed',
                        reason: `页面显示今天已签到（签到 ${card.progress}/${card.target}${card.streakDays != null ? `，连续 ${card.streakDays} 天` : ''}），未发请求`,
                    });
                    return;
                }
                // 页面说没签、服务端说今天已签的情况在下面提交前就被 streak 判据
                // 拦住了（那条判据更早、且不依赖页面），所以这里不需要再判一次。
            }

            const consumed = sameDay ? state.attempts : 0;
            if (!options.force && consumed >= CHECKIN_MAX_ATTEMPTS) {
                await finishCheckin(runId, { status: 'unconfirmed', reason: `今天已尝试签到 ${consumed} 次，明天再试` });
                return;
            }

            let lastError: unknown = null;
            for (let attempt = options.force ? 0 : consumed; attempt < CHECKIN_MAX_ATTEMPTS; attempt += 1) {
                // 停止按钮可能落在两次尝试之间：没有新的提交就不要再发。
                if (attempt > 0 && !(await readRunLive(runId))) return;
                try {
                    const outcome = await submitCheckin();
                    await settleOutcome(runId, today, attempt + 1, outcome, page, pageBefore);
                    return;
                } catch (error) {
                    lastError = error;
                    await writeState({ date: today, attempts: attempt + 1, points: 0, done: false });
                    if (attempt + 1 < CHECKIN_MAX_ATTEMPTS) {
                        await new Promise<void>((resolve) => setTimeout(resolve, CHECKIN_RETRY_DELAY_MS));
                    }
                }
            }

            await finishCheckin(runId, { status: 'failed', reason: reasonOf(lastError) });
        } finally {
            // 只关本轮自己开的页面；复用的那一页留给它的主人。
            await closeRewardsPage(page).catch(() => {});
        }
    } catch (error) {
        await finishCheckin(runId, { status: 'failed', reason: reasonOf(error) });
    }
}

// 一次有响应的签到提交怎么落账。
// - p > 0：真到账，记分数；
// - p = 0：不能直接当成「今天已签」——旧版本号提交也会这样。判定顺序：
//   1) 刷新 /earn 重读卡片：签到 1/1 或连续天数比提交前多 → 服务端确实记下了；
//   2) 卡片仍显示未签、天数也没变 → 这次被拒绝，按待确认收尾并回滚当天尝试；
//   3) 读不到卡片 → 退回 /dapi/me 的 streak（原来的判据）。
async function settleOutcome(
    runId: number,
    today: string,
    attempts: number,
    outcome: ReadSubmitResult,
    page: RewardsPageSession | null,
    pageBefore: CardProbe | null
): Promise<void> {
    const points = outcome.awarded ?? 0;
    if (points > 0) {
        await writeState({ date: today, attempts, points, done: true });
        await finishCheckin(runId, {
            status: 'completed',
            reason: `已签到：+${points} 分${outcome.balance != null ? `（账号总分 ${outcome.balance}）` : ''}`,
        });
        return;
    }

    // 收到 200 但没加分：先看页面，页面最接近“服务端已经承认”的事实。
    const pageAfter = page ? await probeCards(runId, page, { reload: true }).catch(() => null) : null;
    const after = pageAfter?.checkin ?? null;
    if (after) {
        const grew = pageBefore?.checkin?.streakDays != null && after.streakDays != null
            ? after.streakDays > pageBefore.checkin.streakDays
            : false;
        await logEvent('task', 'checkin.page.after', {
            runId,
            d: { signedToday: after.signedToday, streakDays: after.streakDays ?? -1, grew },
        });
        if (after.signedToday || grew) {
            await writeState({ date: today, attempts, points: 0, done: true });
            await finishCheckin(runId, {
                status: 'completed',
                reason: `已签到：本次未加分，页面确认已记录（签到 ${after.progress}/${after.target}${after.streakDays != null ? `，连续 ${after.streakDays} 天` : ''}）`,
            });
            return;
        }
        // 页面明确还是没签：这次提交没有生效。
        await writeState({ date: today, attempts, points: 0, done: false });
        await revokeAttempt(runId, 'checkin', today).catch(() => {});
        await finishCheckin(runId, {
            status: 'unconfirmed',
            reason: `签到请求没有加分；刷新后页面仍显示签到 ${after.progress}/${after.target}，可能被拒绝`,
        });
        return;
    }

    const signedToday = await streakSaysToday(today);
    if (signedToday === true) {
        await writeState({ date: today, attempts, points: 0, done: true });
        await finishCheckin(runId, { status: 'not-needed', reason: '服务端显示今天已经签到过了，本次没有重复加分' });
        return;
    }

    await writeState({ date: today, attempts, points: 0, done: false });
    // 服务端没记下这次签到：把当天的自动尝试撤回，6 小时的检查还能再试一次。
    await revokeAttempt(runId, 'checkin', today).catch(() => {});
    await finishCheckin(runId, {
        status: 'unconfirmed',
        reason: signedToday === false
            ? '签到请求没有加分，服务端也没有记下今天，可能被拒绝了'
            : '签到请求没有加分，且无法确认今天是否已签',
    });
}

function reasonOf(error: unknown): string {
    if (error instanceof Error && error.message) return error.message;
    return '每日签到失败';
}