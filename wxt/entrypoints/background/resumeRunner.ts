// 浏览器重启后的一轮如何继续。
//
// 重启会带走 worker、定时器和报警，但本地存储里的轮次记录、搜索进度、阅读进度
// 都还在。以前的做法是把整轮判为中断、回滚当天尝试，再从头开始一轮——用户看到
// 的就是「关掉浏览器再打开，任务重新跑一遍」。
//
// 现在分成两种任务处理：
// - 可以接着做的（搜索、阅读）：保留本轮记录与进度，从断点继续；
// - 一天只做一次的（每日活动、领取积分、签到、更多活动）：不重做。它们进展到
//   哪一步无从确认，按「结果待确认」写下来，当天的尝试保留，不再重跑。
//
// 这样「继续任务」只补没做完的部分，也不会因为重启而把当天的活动做第二遍。
import type { TaskKind, TaskRunState } from '@/entrypoints/utils/runState';
import { localDateId } from '@/entrypoints/utils/localDate';
import { endRun, readConfig, revokeAttempt, settleUnresolved, currentRun, currentStage, claimNextStage } from './taskRun';
import { finishSearch, resumeSearches, stopSearches } from './searchRunner';
import { finishRead, resumeReading, stopReading } from './readRunner';
import { finishCheckin } from './checkinRunner';
import { finishOffers } from './offersRunner';
import { probeNormalWindow } from './tabWindow';

// 一天只做一次的任务：重启后不重做，只写结果待确认。
const ONE_SHOT_KINDS: TaskKind[] = ['daily', 'claim', 'checkin', 'offers'];

const RESTART_REASON = '浏览器已重启，未能确认结果';

// 继续上一轮。返回 true 表示这一轮还能继续（记录仍在），false 表示已经收尾。
export async function resumeStaleRound(run: TaskRunState): Promise<boolean> {
    // 重启前挂着的报警都属于旧会话，先清掉；下一步会重新排。
    await stopSearches();
    await stopReading();

    const before = await currentRun();
    if (!before || before.id !== run.id) return false;

    // 一天一次的任务：不重做，写结果待确认并结束该项。当天的尝试保留，
    // 所以今天的自动检查不会再把它们跑第二遍。
    for (const kind of ONE_SHOT_KINDS) {
        if (!run[kind]) continue;
        await markOneShot(run.id, kind);
    }

    // 只有队列里的当前阶段能恢复。旧记录没有队列时，claimNextStage 会按剩余
    // 任务顺序补出来；一天一次的任务已经在上一步收掉，所以这里只会轮到搜索
    // 或阅读。
    const stage = (await currentStage(run.id)) ?? (await claimNextStage(run.id));
    if (!stage) return (await currentRun()) != null;

    const probe = await probeNormalWindow();
    const windowId = probe.known ? probe.windowId : undefined;
    if (stage.includes('search')) {
        const config = await readConfig();
        if (!config) {
            await finishSearch(run.id, { status: 'failed', reason: '本轮搜索配置丢失' });
        } else {
            await resumeSearches(run.id, config, windowId);
        }
    }
    if (stage.includes('read')) await resumeReading(run.id);

    const after = await currentRun();
    return after != null && after.id === run.id;
}

async function markOneShot(runId: number, kind: TaskKind): Promise<void> {
    const result = { status: 'unconfirmed' as const, reason: RESTART_REASON };
    switch (kind) {
        case 'checkin':
            await finishCheckin(runId, result);
            return;
        case 'offers':
            // 它的页面随会话一起没了；收尾只写结果与轮次标记。
            await finishOffers(runId, result);
            return;
        case 'daily':
        case 'claim': {
            // 判断这一天的看板任务到底有没有开始过。开始过（记过开始时刻或标签页）
            // 就按待确认收下，当天不重做；完全没开始则收回当天的尝试，让这次重启
            // 之后的自动检查还能把它补跑一次。
            const started = await dashboardStarted(runId);
            if (started) {
                await settleUnresolved(runId, [kind], result);
                await endRun(runId, kind);
                return;
            }
            await writeNotStarted(runId, kind);
            await revokeAttempt(runId, kind, localDateId()).catch(() => {});
            await endRun(runId, kind);
            return;
        }
        default:
            return;
    }
}

// 看板任务是否已经开始：与 abandonRun 的判据一致——记过开始时刻，或已经开出过
// 自己的那个标签页。
async function dashboardStarted(runId: number): Promise<boolean> {
    const state = await currentRun();
    if (!state || state.id !== runId) return true;
    return state.dashboardStartedAt != null || state.dashboardTabId != null;
}

// 完全没开始的任务写成「未执行」，与启动清理使用的说法一致；结果行因此显示
// 「未执行」并给出重试入口，而不是含糊的待确认。
async function writeNotStarted(runId: number, kind: TaskKind): Promise<void> {
    await settleUnresolved(runId, [kind], { status: 'not-started', reason: '浏览器已重启，任务未开始' });
}