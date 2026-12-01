import { browser } from 'wxt/browser';

// 浏览器冷启动时，service worker 可能先于第一个窗口就绪被唤醒；此时
// tabs.create 会抛 "No current window"，一整轮任务就这样以失败收场，还要等到
// 六小时后的自动检查才会再试。开标签前先找一个普通窗口，把它的 id 交给
// create，页面就落在一个真实存在的窗口里。
//
// 只认普通窗口：popup、面板和 devtools 窗口承载不了 Rewards 页面，也不是用户
// 所说的"浏览器窗口"。
export type WindowProbe =
    // 拿到了答案。windowId 为 undefined 表示确实一个普通窗口都没有。
    | { known: true; windowId?: number }
    // windows API 不可用（个别环境），无法判断：调用方不能替用户判定"没有窗口"，
    // 只能按原来的方式创建标签，让 create 自己说话。
    | { known: false };

export async function probeNormalWindow(): Promise<WindowProbe> {
    try {
        const windows = await browser.windows.getAll({ windowTypes: ['normal'] });
        const normal = windows.find((window) => window.type === 'normal' && window.id != null);
        return { known: true, windowId: normal?.id };
    } catch {
        return { known: false };
    }
}

// 环境未就绪（还没有窗口）和任务本身失败要分开：前者不该算作"今天已经试过"。
// 六小时后的自动检查会因为 attempts 里记着今天而跳过，这一天的任务就废了；
// 而这一轮其实什么都没做，理应留给下一次检查重跑。
const WINDOW_UNAVAILABLE_PATTERN = /no current window|no window|no normal window|cannot create tab/i;

export function isWindowUnavailableError(error: unknown): boolean {
    const message = error instanceof Error ? error.message : String(error);
    return WINDOW_UNAVAILABLE_PATTERN.test(message);
}

// 展示给用户的原因：浏览器原话（"No current window"）读起来像 bug，说清楚是
// 环境还没就绪。
export const NO_WINDOW_REASON = '浏览器还没有可用窗口';

// create 的参数：有窗口就明确落到它里面，没有就沿用原来的调用方式。
export function withWindowId<T extends object>(info: T, windowId?: number): T & { windowId?: number } {
    return windowId != null ? { ...info, windowId } : info;
}

// 调用方没带窗口时再探一次：后面的搜索步骤由 alarm 触发，worker 可能已经换过
// 一批，不知道本轮开始时用的是哪个窗口。
export async function resolveWindowId(windowId?: number): Promise<number | undefined> {
    if (windowId != null) return windowId;
    const probe = await probeNormalWindow();
    return probe.known ? probe.windowId : undefined;
}
