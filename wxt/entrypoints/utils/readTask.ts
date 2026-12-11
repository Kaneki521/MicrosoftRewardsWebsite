// Microsoft Rewards 阅读任务的协议常量与纯函数。
//
// 从油猴脚本 “Microsoft Rewards - Reading Only” 1.7.0 迁移而来。这里只保留
// 与浏览器无关的部分：OAuth 参数、接口地址、报警名、授权码提取和任务进度判读。
// 页面上下文里的东西（右下角浮动面板、GM_* 存储、prompt/alert、完成后跳转）
// 不随之迁移，它们在扩展里分别由弹窗、storage、内联提示和轮次结束代替。

// 阅读任务在 Rewards 里的 offer id。
export const READ_OFFER_ID = 'ENUS_readarticle3_30points';

// 脚本使用的公开 OAuth 客户端（Microsoft 账号的 “desktop” 流程）。
export const READ_CLIENT_ID = '0000000040170455';
export const READ_SCOPE = 'service::prod.rewardsplatform.microsoft.com::MBI_SSL';
export const READ_REDIRECT_URI = 'https://login.live.com/oauth20_desktop.srf';
export const READ_AUTHORIZE_URL = 'https://login.live.com/oauth20_authorize.srf';
export const READ_TOKEN_URL = 'https://login.live.com/oauth20_token.srf';

// Rewards 移动端接口。AppId 与 country 必须与请求头、请求体一致，
// 否则同一个账号读不到这份 offer。
export const READ_API_BASE = 'https://prod.rewardsplatform.microsoft.com/dapi';
// 客户端版本号：必须与手机 App 一致（抓包确认 32.6）。签到（type=103）用旧版本号
// 提交时服务端会返回 p=0、一分不加，所以这里跟着 App 走。
export const READ_APP_ID = 'SAAndroid/32.6.2110003561';
// 原脚本固定使用 cn；这是该 offer 的账号区域标记，不是界面语言。
export const READ_COUNTRY = 'cn';
// 请求头里的三项目标值，取自手机 App 的真实抓包。缺了它们阅读提交也能成功，
// 补上是为了和 App 的行为一致，减少被当成异常客户端的机会。
export const READ_PARTNER_ID = 'startapp';
export const READ_LANGUAGE = 'zh';
export const READ_FLIGHTS = 'rwgobig';

// 活动类型：阅读与签到走同一个 POST /me/activities 端点，只有 type 不同。
export const READ_ACTIVITY_TYPE = 101;
export const CHECKIN_ACTIVITY_TYPE = 103;
// 签到每天最多尝试的次数：1 次 + 2 次重试。
export const CHECKIN_MAX_ATTEMPTS = 3;

// streak 那条 offer 的属性名。它的 last_updated 是「最近一次签到」的唯一可靠信号：
// Gamification_Sapphire_DailyCheckIn 那条记录的 progress/complete/last_updated 永远不变。
const STREAK_TYPE = 'streak';

// 「2026/12/7 10:26:19」这种没有补零的日期，转成本地日历日 id（2026-12-07）。
// 解析不出来时返回 null，调用方按「不知道」处理，不要当成今天。
export function dateIdOfRewardsStamp(value: unknown): string | null {
    const text = typeof value === 'string' ? value.trim() : '';
    const match = /^(\d{4})\/(\d{1,2})\/(\d{1,2})/.exec(text);
    if (!match) return null;
    const year = Number(match[1]);
    const month = Number(match[2]);
    const day = Number(match[3]);
    if (!(month >= 1 && month <= 12 && day >= 1 && day <= 31)) return null;
    return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

// 最近一次签到的本地日期；响应里没有 streak 记录时返回 null。
export function streakLastCheckinFromMe(payload: unknown): string | null {
    const promotions = asRecord(asRecord(payload)?.response)?.promotions;
    if (!Array.isArray(promotions)) return null;
    for (const item of promotions) {
        const attributes = asRecord(asRecord(item)?.attributes);
        if (attributes?.type !== STREAK_TYPE) continue;
        return dateIdOfRewardsStamp(attributes.last_updated);
    }
    return null;
}

// 单轮最多提交次数，沿用原脚本的 11 次上限。服务端 max 更小的时候以服务端为准。
export const READ_MAX_SUBMISSIONS = 11;

// 连续多少次提交没有到账，就认定本周期已满、不再空转。
// 每步之间是 15–20 秒，等到这个次数时积分已经结算完毕。
export const READ_NO_CREDIT_LIMIT = 2;

// 每次提交之间的随机间隔（原脚本 15–20 秒）。
export const READ_DELAY_MIN_MS = 15000;
export const READ_DELAY_MAX_MS = 20000;

// 单次 HTTP 请求超时（原脚本 GM_xmlhttpRequest 的 timeout）。
export const READ_REQUEST_TIMEOUT_MS = 20000;

// 本地存储键。授权信息只写 local：令牌不应随 sync 设置同步到其他设备。
export const READ_AUTH_KEY = 'readAuth';
export const READ_PROGRESS_KEY = 'readProgress';
// 最近一次 /dapi/me 里阅读记录的原始解读，只写 local、只进诊断导出。
export const READ_OFFERS_KEY = 'readOffers';

// 报警名带上轮次与步骤，过期报警因此只能被它自己那一轮认领。
export const READ_ALARM_PREFIX = 'readActivity';

// “搜索结束后等待若干秒再开始阅读”的起跑报警。与提交步骤分开命名，
// 这样停止时能一起清掉，又不会被步骤解析误认。
export const READ_START_ALARM_PREFIX = 'readStart';

// 一轮阅读在没有任何新步骤记录时的兜底时限。正常等待是 15–20 秒加报警下限；
// 远超这个值说明后台在两步之间被销毁了，由 tabCleanup 的巡检收尾。
export const READ_ROUND_FALLBACK_MS = 15 * 60 * 1000;

export interface ReadAuth {
    // Authorization Code 只在首次换 token 时有值，换到 refresh token 后即失效。
    code?: string;
    refreshToken?: string;
    // Access Token 的缓存。服务工作线程会被回收，缓存必须落在 storage 里。
    accessToken?: string;
    accessTokenExpiresAt?: number;
    // 最近一次成功授权的时刻，弹窗用来显示 “已授权”。
    authorizedAt?: number;
    // 最近一次失败的简短原因。不含 URL、令牌或响应正文。
    lastError?: string;
    lastErrorAt?: number;
}

// 一轮阅读的进度。这里有两个不同单位的数，任何时候都不能相加或直接比较：
// - max / credited 是服务端给的“积分”；
// - submitted / claimed / target 是“本轮提交次数”与“单轮提交上限”。
//
// 判定完成只看 credited（本轮真的到账了多少分），不看 /dapi/me 里那份 offer 记录：
// 那个 progress/complete 会长时间停在上一周期的满值（30/30、10/10、complete=true），
// 即使当天只做了 3 次提交也照样报满。每次提交真正到账 3 分，只在 POST 响应的
// activity.p 与 balance 上体现。
export interface ReadRunProgress {
    runId: number;
    // 本周期的积分目标（服务器报的 max，通常 30）。
    max: number;
    // 单轮提交次数上限，由 readTargetFor 算出，只用来封顶，不代表积分目标。
    target: number;
    // 本轮已确认提交的次数。
    submitted: number;
    // 已经认领（正在提交或已提交）的步骤号，用于让定时器和兜底报警只跑一次。
    claimed: number;
    isReading: boolean;
    // 本轮实际到账的积分，按每次提交响应里的点数累加。
    credited: number;
    // 连续多少次提交没有到账。到上限就说明本周期已满，不再空转。
    noCredit: number;
    // 最近一次读到的账号总分，用来给“到账”做兜底判断，也写进弹窗与诊断。
    balance: number;
}

export interface ReadTaskInfo {
    progress: number;
    max: number;
}

// 一条命中阅读 offer 的 promotions 记录。同一个 offerid 在响应里出现多次时
// 全都留在这里：readTaskFromMe 只取第一条，一旦第一条是跨日残留的满值，
// 判定就会整天不执行，而导出里能看到到底有几条、各自是多少。
export interface ReadOfferEntry {
    offerid: string;
    progress: number;
    max: number;
    attributes: Record<string, string | number | boolean>;
}

// 最近一次 /dapi/me 里阅读相关记录的快照，只用于诊断导出。
export interface ReadOfferSnapshot {
    at: number;
    // 响应里 promotions 数组的长度，以及命中该 offerid 的条目数。
    promotionCount: number;
    matched: number;
    offers: ReadOfferEntry[];
}

function asRecord(value: unknown): Record<string, unknown> | null {
    return value != null && typeof value === 'object' ? value as Record<string, unknown> : null;
}

function toCount(value: unknown): number {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

// 授权 URL。与原脚本一致，不带 state：这是公开客户端的 desktop 流程，
// 回调页把 code 交回扩展后立刻换取令牌，code 不会被复用。
export function buildReadAuthUrl(): string {
    const params = new URLSearchParams({
        client_id: READ_CLIENT_ID,
        scope: READ_SCOPE,
        response_type: 'code',
        redirect_uri: READ_REDIRECT_URI,
    });
    return `${READ_AUTHORIZE_URL}?${params.toString()}`;
}

// 兼容三种输入：完整回调 URL、`?code=XXX` 片段、直接粘贴的 Authorization Code。
// 与脚本的 extractCode 行为一致，包括 M. 开头的旧式 code。
export function extractAuthCode(input: unknown): string {
    const text = String(input ?? '').trim();
    if (!text) return '';

    try {
        const url = new URL(text);
        const code = url.searchParams.get('code');
        if (code) return code;
    } catch {
        // 不是完整 URL，继续按片段或裸 code 处理。
    }

    const matchCode = /[?&]code=([^&\s]+)/i.exec(text);
    if (matchCode) {
        try {
            return decodeURIComponent(matchCode[1]);
        } catch {
            return matchCode[1];
        }
    }

    const matchM = /M\.[^&\s]+/.exec(text);
    if (matchM) return matchM[0];

    if (!text.includes('://')) return text;

    return '';
}

// 服务端 max 与扩展单轮上限取小。max 缺失或非正数时返回 0，由调用方判为不可执行。
export function readTargetFor(max: number): number {
    const safeMax = toCount(max);
    if (safeMax === 0) return 0;
    return Math.min(safeMax, READ_MAX_SUBMISSIONS);
}

export function nextReadDelayMs(random: () => number = Math.random): number {
    const spread = READ_DELAY_MAX_MS - READ_DELAY_MIN_MS;
    return READ_DELAY_MIN_MS + Math.floor(random() * (spread + 1));
}

export function readAlarmName(runId: number, step: number): string {
    return `${READ_ALARM_PREFIX}:${runId}:${step}`;
}

export function isReadAlarm(name: string): boolean {
    return name === READ_ALARM_PREFIX || name.startsWith(`${READ_ALARM_PREFIX}:`);
}

export function parseReadAlarm(name: string): { runId: number; step: number } | null {
    const match = /^readActivity:(\d+):(\d+)$/.exec(name);
    if (!match) return null;
    return { runId: Number(match[1]), step: Number(match[2]) };
}

export function readStartAlarmName(runId: number): string {
    return `${READ_START_ALARM_PREFIX}:${runId}`;
}

export function isReadStartAlarm(name: string): boolean {
    return name.startsWith(`${READ_START_ALARM_PREFIX}:`);
}

export function parseReadStartAlarm(name: string): { runId: number } | null {
    const match = /^readStart:(\d+)$/.exec(name);
    if (!match) return null;
    return { runId: Number(match[1]) };
}

// 从 /dapi/me 的响应里取出阅读任务的进度。找不到 offer 时返回 null，
// 由调用方区分 “没有这个任务” 和 “接口失败”。
export function readTaskFromMe(payload: unknown): ReadTaskInfo | null {
    const first = readOffersFromMe(payload)[0];
    if (!first) return null;
    return { progress: first.progress, max: first.max };
}

// 属性的诊断导出只保留标量，字符串截到 200 字符：这里要能看出 offer 的
// 原始字段（title/description 之类），又不至于把整段页面文案塞进诊断文件。
const ATTRIBUTE_TEXT_LIMIT = 200;

function scalarAttributes(attributes: Record<string, unknown>): Record<string, string | number | boolean> {
    const picked: Record<string, string | number | boolean> = {};
    for (const [key, value] of Object.entries(attributes)) {
        if (typeof value === 'number') picked[key] = Number.isFinite(value) ? value : 0;
        else if (typeof value === 'boolean') picked[key] = value;
        else if (typeof value === 'string') picked[key] = value.slice(0, ATTRIBUTE_TEXT_LIMIT);
    }
    return picked;
}

// 命中阅读 offer 的全部记录（按响应顺序）。同一 offerid 出现多次是已知现象：
// 只有第一条会被 readTaskFromMe 采用，所以把条数与各条进度都留作诊断依据。
export function readOffersFromMe(payload: unknown): ReadOfferEntry[] {
    const response = asRecord(asRecord(payload)?.response);
    const promotions = response?.promotions;
    if (!Array.isArray(promotions)) return [];

    const entries: ReadOfferEntry[] = [];
    for (const item of promotions) {
        const attributes = asRecord(asRecord(item)?.attributes);
        if (attributes?.offerid !== READ_OFFER_ID) continue;
        entries.push({
            offerid: READ_OFFER_ID,
            progress: toCount(attributes.progress),
            max: toCount(attributes.max),
            attributes: scalarAttributes(attributes),
        });
    }
    return entries;
}

// promotions 的总条数：没有命中 offerid 时也能看出响应本身是不是空的。
export function promotionCountOf(payload: unknown): number {
    const promotions = asRecord(asRecord(payload)?.response)?.promotions;
    return Array.isArray(promotions) ? promotions.length : 0;
}

// 授权信息是否足以发起一次请求：refresh token 或尚未使用过的授权码。
// access token 只是缓存，单凭它过期后无法续期。
export function hasReadCredentials(auth: ReadAuth | null | undefined): boolean {
    if (!auth) return false;
    return Boolean(String(auth.refreshToken ?? '').trim() || String(auth.code ?? '').trim());
}

export function readAuthIsFresh(auth: ReadAuth | null | undefined): boolean {
    if (!auth?.accessToken) return false;
    const expiresAt = Number(auth.accessTokenExpiresAt) || 0;
    // 留一分钟余量，避免请求发出时刚好过期。
    return expiresAt > Date.now() + 60000;
}

// 旧版本写下的记录没有 credited/noCredit/balance，判定处不能读到 undefined。
export function normalizedProgress(progress: ReadRunProgress | null): ReadRunProgress | null {
    if (!progress) return null;
    const count = (value: unknown): number => {
        const n = Number(value);
        return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    };
    return {
        ...progress,
        max: count(progress.max),
        target: count(progress.target),
        submitted: count(progress.submitted),
        claimed: count(progress.claimed),
        credited: count(progress.credited),
        noCredit: count(progress.noCredit),
        balance: count(progress.balance),
    };
}
