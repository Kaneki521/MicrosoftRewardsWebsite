import { RECOGNIZER_VERSION, RECOGNITION_CAUSES } from '@/entrypoints/utils/rewardsRecognition';
import type { ReadOfferSnapshot, ReadRunProgress } from '@/entrypoints/utils/readTask';
import type { DebugLogEntry } from '@/entrypoints/utils/debugLog';
import { TASK_KINDS, type RunProgress, type TaskResult, type TaskResults, type TaskRunState } from '@/entrypoints/utils/runState';

// A11 脱敏诊断。导出不是存储对象的拷贝，而是白名单字段的重新构造：
// 每个字段单独取值并校验，存储里出现的其他内容（账号、邮箱、Cookie、
// Token、带查询参数的 URL、页面 HTML、搜索词）没有进入导出的通路。
// 显示用 reason 也不导出：它可能拼进了 error.message，无法保证不含 URL；
// 定位用的错误原因是封闭枚举的结构化 cause，见 rewardsRecognition。
export interface DiagnosticInput {
    extensionVersion: string;
    userAgent: string;
    // 导出生成时刻，用于判断各时间字段的新旧。
    now: number;
    run: TaskRunState | null;
    results: TaskResults;
    progress: RunProgress | null;
    // dailyCheck 闹钟的 scheduledTime；闹钟未创建时为 null。
    nextCheckAt: number | null;
    // 本地 dailyCheckScheduledAt 的值：后台最后一次创建或清除闹钟的时刻。
    scheduleNotedAt: number | null;
    // 本轮阅读的提交记录。阅读不打开页面，结果的“已提交几次、服务器多少分”
    // 只能从这条记录看清，所以它进导出。
    readProgress?: ReadRunProgress | null;
    // 最近一次 /dapi/me 里命中阅读 offer 的原始解读：同一 offerid 出现多条时
    // 判定只用第一条，条数与各条进度是排查“跳过”的关键证据。
    readOffers?: ReadOfferSnapshot | null;
    // 后台最近的状态变化记录（环形缓冲的最后一段）。MV3 回收 worker 后
    // console 会一起消失，这份记录是唯一能还原“卡在哪一步”的现场。
    log?: DebugLogEntry[] | null;
}

export interface DiagnosticTaskResult {
    status: string;
    // 仅识别器写入的封闭枚举（RECOGNITION_CAUSES）里的值会被带上。
    cause?: string;
    recognizerVersion?: number;
    at?: string;
    runId?: number;
}

export interface DiagnosticRun {
    id: number;
    phase: string;
    // 存储里的开始时间不合形状时为 null，不回退成其他时刻。
    startedAt: string | null;
    tasks: { search: boolean; daily: boolean; claim: boolean; read: boolean; checkin: boolean; offers: boolean };
    progress: { opened: number; total: number; isSearching: boolean };
}

export interface DiagnosticReport {
    extensionVersion: string;
    userAgent: string;
    generatedAt: string;
    // 当前识别器版本；各行结果另带写入它的识别器版本。
    recognizerVersion: number;
    run: DiagnosticRun | null;
    results: Partial<Record<string, DiagnosticTaskResult>>;
    schedule: { nextCheckAt: string | null; notedAt: string | null };
    // 本轮阅读的提交次数（submitted/target）与实际到账积分（credited/max）。
    read: DiagnosticReadProgress | null;
    // /dapi/me 里命中阅读 offer 的全部记录（最近一次读取的快照）。
    readOffers: DiagnosticReadOffers | null;
    // 最近的状态变化，按时间正序，最后一条最新。
    log: DiagnosticLogEntry[];
}

export interface DiagnosticLogEntry {
    at: string;
    kind: string;
    event: string;
    runId: number | null;
    detail: Record<string, string | number | boolean> | null;
}

export interface DiagnosticReadProgress {
    runId: number | null;
    // 积分：本周期的目标、本轮实际到账、最近一次提交后的账号总分。
    max: number;
    credited: number;
    balance: number;
    // 提交次数：本轮已提交、已认领的步骤、单轮上限。
    submitted: number;
    claimed: number;
    target: number;
    // 连续未到账的次数与“正在提交”标记。
    noCredit: number;
    isReading: boolean;
}

export interface DiagnosticReadOffer {
    // 命中记录里的 offerid（协议常量），属性只保留标量、长文本截断。
    offerid: string;
    progress: number;
    max: number;
    attributes: Record<string, string | number | boolean>;
}

export interface DiagnosticReadOffers {
    at: string | null;
    // 响应里 promotions 的总条数与命中该 offerid 的条数。
    promotionCount: number;
    matched: number;
    offers: DiagnosticReadOffer[];
}

const CAUSE_SET: ReadonlySet<string> = new Set(RECOGNITION_CAUSES);
const STATUS_SET: ReadonlySet<string> = new Set(['running', 'completed', 'not-needed', 'failed', 'unconfirmed', 'cancelled', 'not-started']);
const PHASE_SET: ReadonlySet<string> = new Set(['running', 'stopping']);

function iso(value: unknown): string | null {
    return typeof value === 'number' && Number.isFinite(value) ? new Date(value).toISOString() : null;
}

function num(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function flag(value: unknown): boolean {
    return value === true;
}

function taskResult(row: TaskResult | undefined): DiagnosticTaskResult | undefined {
    if (row == null || typeof row.status !== 'string' || !STATUS_SET.has(row.status)) return undefined;
    const picked: DiagnosticTaskResult = { status: row.status };
    if (typeof row.cause === 'string' && CAUSE_SET.has(row.cause)) picked.cause = row.cause;
    if (num(row.recognizerVersion) != null) picked.recognizerVersion = row.recognizerVersion;
    if (num(row.at) != null) picked.at = iso(row.at) ?? undefined;
    if (num(row.runId) != null) picked.runId = row.runId;
    return picked;
}

// 阅读记录的属性只导出标量：这一层的白名单和 readTask 里的解析各自独立，
// 存储被污染时也不会把对象或长文本原样带进导出文件。字符串里的链接一律
// 替换成占位符——活动的 description 可能带查询参数的 URL，导出不承诺脱敏它。
const READ_ATTRIBUTE_TEXT_LIMIT = 200;

function attributeText(value: string): string {
    return value.replace(/https?:\/\/\S+/gi, '[link]').slice(0, READ_ATTRIBUTE_TEXT_LIMIT);
}

function readAttributes(value: unknown): Record<string, string | number | boolean> {
    const picked: Record<string, string | number | boolean> = {};
    if (value == null || typeof value !== 'object' || Array.isArray(value)) return picked;
    for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
        if (typeof raw === 'number' && Number.isFinite(raw)) picked[key.slice(0, 64)] = raw;
        else if (typeof raw === 'boolean') picked[key.slice(0, 64)] = raw;
        else if (typeof raw === 'string') picked[key.slice(0, 64)] = attributeText(raw);
    }
    return picked;
}

function count(value: unknown): number {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

function readProgressOf(progress: ReadRunProgress | null | undefined): DiagnosticReadProgress | null {
    if (progress == null || typeof progress !== 'object') return null;
    return {
        runId: num(progress.runId) ?? null,
        max: count(progress.max),
        credited: count(progress.credited),
        balance: count(progress.balance),
        submitted: count(progress.submitted),
        claimed: count(progress.claimed),
        target: count(progress.target),
        noCredit: count(progress.noCredit),
        isReading: flag(progress.isReading),
    };
}

function readOffersOf(snapshot: ReadOfferSnapshot | null | undefined): DiagnosticReadOffers | null {
    if (snapshot == null || typeof snapshot !== 'object') return null;
    const offers: DiagnosticReadOffer[] = [];
    if (Array.isArray(snapshot.offers)) {
        for (const entry of snapshot.offers) {
            if (entry == null || typeof entry !== 'object') continue;
            offers.push({
                offerid: typeof entry.offerid === 'string' ? entry.offerid.slice(0, 64) : '',
                progress: count(entry.progress),
                max: count(entry.max),
                attributes: readAttributes(entry.attributes),
            });
        }
    }
    return {
        at: iso(snapshot.at),
        promotionCount: count(snapshot.promotionCount),
        matched: count(snapshot.matched),
        offers,
    };
}

export function buildDiagnosticReport(input: DiagnosticInput): DiagnosticReport {
    const run = input.run != null && num(input.run.id) != null && typeof input.run.phase === 'string' && PHASE_SET.has(input.run.phase)
        ? {
            id: input.run.id,
            phase: input.run.phase,
            startedAt: iso(input.run.startedAt),
            // 本轮被要求执行哪些任务；不含标签页 id 与设置数值。
            tasks: {
                search: flag(input.run.search),
                daily: flag(input.run.daily),
                claim: flag(input.run.claim),
                read: flag(input.run.read),
                checkin: flag(input.run.checkin),
                offers: flag(input.run.offers),
            },
            progress: {
                opened: num(input.progress?.opened) ?? 0,
                total: num(input.progress?.total) ?? 0,
                isSearching: flag(input.progress?.isSearching),
            },
        }
        : null;

    const results: Partial<Record<string, DiagnosticTaskResult>> = {};
    for (const kind of TASK_KINDS) {
        const picked = taskResult(input.results[kind]);
        if (picked != null) results[kind] = picked;
    }

    return {
        extensionVersion: input.extensionVersion,
        userAgent: input.userAgent,
        generatedAt: new Date(input.now).toISOString(),
        recognizerVersion: RECOGNIZER_VERSION,
        run,
        results,
        schedule: {
            nextCheckAt: iso(input.nextCheckAt),
            notedAt: iso(input.scheduleNotedAt),
        },
        read: readProgressOf(input.readProgress),
        readOffers: readOffersOf(input.readOffers),
        log: logOf(input.log),
    };
}

// 日志只保留字段清晰的部分；detail 里的值原样带出（写入方只放短标量）。
function logOf(entries: DebugLogEntry[] | null | undefined): DiagnosticLogEntry[] {
    if (!Array.isArray(entries)) return [];
    const out: DiagnosticLogEntry[] = [];
    for (const entry of entries) {
        if (!entry || typeof entry !== 'object') continue;
        const scalar = entry.d && typeof entry.d === 'object' ? entry.d : undefined;
        out.push({
            at: iso(num(entry.t) ?? 0) ?? new Date(0).toISOString(),
            kind: String(entry.k ?? ''),
            event: String(entry.ev ?? ''),
            runId: num(entry.runId) ?? null,
            detail: scalar
                ? Object.fromEntries(
                    Object.entries(scalar)
                        .filter(([, value]) => ['string', 'number', 'boolean'].includes(typeof value))
                        .map(([key, value]) => [key, typeof value === 'string' ? value.slice(0, 120) : value as number | boolean])
                )
                : null,
        });
    }
    return out;
}

export function formatDiagnosticReport(report: DiagnosticReport): string {
    return JSON.stringify(report, null, 2);
}

// 导出文件名只含扩展版本与本地日期，不含任何用户数据。
export function diagnosticFileName(extensionVersion: string, now: number): string {
    const date = new Date(now);
    const pad = (value: number): string => String(value).padStart(2, '0');
    const day = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
    return `rewards-diagnostics-v${extensionVersion}-${day}.json`;
}

// 弹窗内的本地下载：Blob + 隐藏锚点，不需要 downloads 权限，不离开本机。
export function downloadDiagnostics(text: string, fileName: string): void {
    const url = URL.createObjectURL(new Blob([text], { type: 'application/json' }));
    const anchor = document.createElement('a');
    anchor.href = url;
    anchor.download = fileName;
    anchor.click();
    // 立即 revoke 可能截断尚未开始的读取，延后一拍释放。
    setTimeout(() => URL.revokeObjectURL(url), 0);
}
