// 后台的运行记录。
//
// 为什么需要它：MV3 的 Service Worker 会在空闲 30 秒后被回收，console 里的输出
// 随之消失，浏览器也不留扩展的日志文件。2026-12-13 那次「更多活动卡住」只能靠
// 存储里的两个时间戳反推（相隔 310 秒，正好是看门狗阈值），无法判断到底是后台
// 被回收、还是点击把页面导航走了。这类问题必须留下发生在现场的记录。
//
// 设计取舍：
// - 只写 storage.local 里的环形缓冲，不写文件（MV3 没有合适的文件通道）；
// - 只记「状态变化」，不在循环里写（点击进度由调用方按需记一条）；
// - 上限 300 条，约 50 KB，远低于 storage 配额；
// - 只记状态与原因，不记 URL 查询串、令牌、cookie。
import { getStorageItem, setStorageItem } from '@/entrypoints/hooks/useStorage';
import { StorageValues } from '@/entrypoints/enums/storageValues';

export type DebugLogKind = 'round' | 'task' | 'offers' | 'alarm' | 'sweep' | 'resume';

export interface DebugLogEntry {
    // 写入时刻（epoch ms）。
    t: number;
    // 分类，方便在导出里按类看。
    k: DebugLogKind;
    // 事件名，短、稳定，例如 'offers.click.sent'。
    ev: string;
    runId?: number;
    // 附加上下文，只放短值。
    d?: Record<string, string | number | boolean | null>;
}

export const DEBUG_LOG_KEY = 'debugLog';

// 环形缓冲容量。300 条约等于最近两三轮的完整链路。
const LOG_CAPACITY = 300;

// 最近一次写失败时不再重复报警：日志本身不该影响任务。
let lastWriteFailed = false;

export async function readDebugLog(): Promise<DebugLogEntry[]> {
    return (await getStorageItem<DebugLogEntry[]>(DEBUG_LOG_KEY, StorageValues.LOCAL)) ?? [];
}

// 记一条。永不抛出：日志是排查辅助，不该让主流程失败。
export async function logEvent(kind: DebugLogKind, event: string, extra: Omit<DebugLogEntry, 't' | 'k' | 'ev'> = {}): Promise<void> {
    try {
        const entries = await readDebugLog();
        entries.push({ t: Date.now(), k: kind, ev: event, ...extra });
        // 超出容量时丢最早的，保留最近的一段。
        const trimmed = entries.length > LOG_CAPACITY ? entries.slice(entries.length - LOG_CAPACITY) : entries;
        await setStorageItem(DEBUG_LOG_KEY, trimmed, StorageValues.LOCAL);
        lastWriteFailed = false;
    } catch {
        // 存储写满或被限流时静默放弃，避免一次日志失败把整轮弄挂。
        lastWriteFailed = true;
    }
}

// 导出用的副本：只给最近 limit 条，供诊断导出使用。
export async function debugLogSnapshot(limit = 200): Promise<DebugLogEntry[]> {
    const entries = await readDebugLog();
    return entries.length > limit ? entries.slice(entries.length - limit) : entries;
}

// 供测试与“清空”用。
export async function clearDebugLog(): Promise<void> {
    await setStorageItem(DEBUG_LOG_KEY, [], StorageValues.LOCAL);
}

export function lastDebugLogWriteFailed(): boolean {
    return lastWriteFailed;
}