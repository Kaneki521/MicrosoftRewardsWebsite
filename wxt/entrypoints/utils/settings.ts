// Single source of truth for setting defaults, used by install seeding,
// background reads (fallbacks), and the popup's useStorage defaults.
export const DEFAULTS = {
    active: true,
    autoDaily: true,
    accountLevel: 'member',
    timeout: 60,
    searches: 5,
    closeTime: 5,
    // When on, each search tab opens its first organic result after a short
    // random delay (without stealing focus); otherwise the tab just loads the SERP.
    // Off by default: navigating off the results page risks the search not being
    // credited, so this stays opt-in.
    openFirstResult: false,
    // When on, the dashboard run also presses "Ready to claim" and confirms in
    // the flyout it opens. Off by default: it clicks through a real transaction
    // on the account, so existing users opt in rather than being enrolled by an
    // update — and with "Daily set" off it is what makes the dashboard tab open
    // at all, which briefly takes focus.
    claimPoints: false,
    // When on, a round also submits the reading activity (the offer the
    // userscript covered) through the Rewards mobile API. Off by default: it is
    // the only task that needs its own OAuth authorization, and an update must
    // not start sending a personal token on the user's behalf unasked.
    autoRead: false,
    // 每日签到（连续签到的第一天卡片）：只发一次 Rewards 移动端接口请求，
    // 每天 5/5/10/10/15/15 分，断签会丢后面的奖励。默认关闭：它写的是账号的
    // 签到记录，和登录/授权一样属于用户自己决定的事。
    autoCheckin: false,
    // When on, a round also opens the Rewards "earn" page and clicks the activity
    // cards there that still award points. Off by default: it opens several tabs
    // in a row and brings each to the front while it does.
    autoOffers: false,
    // Seconds each activity page stays open before the task closes it. The page
    // only credits the visit while it is open, so a value that is too short
    // leaves the card unfinished. Raised by the user when that shows up.
    offerLinger: 10,
    // Seconds to wait after the search task finishes before the reading task
    // starts. 0 starts it immediately; the reading task used to run in parallel
    // with search, which made the two compete for the same account quota.
    readDelay: 20,
    // Whether startup and the daily alarm may start a round on their own.
    // Independent of the three task toggles: those say which tasks a round runs,
    // this says whether a round starts without the user pressing the button.
    // A new install keeps the old behaviour, which was "on whenever any task is".
    autoRunEnabled: true,
    // Seconds to wait after an automatic trigger (browser startup, the six-hour
    // check) before the first tab opens. A cold start can wake this worker before
    // any window, tab or content script is ready, and opening a tab then ends the
    // round with "No current window" — a failure that used to burn the day's
    // attempt. 0 starts immediately.
    autoRunDelay: 10,
    // 每天几点之后才开始自动执行（本地时间）。这个小时之前一律不跑，这一天
    // 的第一轮排在这个小时之后。0 表示“不限时段”：静默窗口为空，全天按间隔跑。
    autoStartHour: 7,
    // 之后每隔几小时检查一次。第一轮之后由它决定后续节奏；落进静默窗口的那次
    // 会被跳过并顺延到下一个开始时刻。
    autoIntervalHours: 6,
} as const;

// Shortcut counts for the search-count field. They are not an account tier:
// clicking one writes `searches` and nothing else. `searches` is the only value
// a round reads.
export const SEARCH_PRESETS = [5, 10, 20] as const;

export type SearchPreset = (typeof SEARCH_PRESETS)[number];

export function matchingSearchPreset(searches: number): SearchPreset | null {
    return (SEARCH_PRESETS as readonly number[]).includes(searches) ? searches as SearchPreset : null;
}

export type NumericSetting = 'searches' | 'timeout' | 'closeTime' | 'readDelay' | 'autoRunDelay' | 'offerLinger';

// Inclusive integer bounds. 0 is a real timeout and a real close time: the
// runner turns a 0s gap into about 1s, and treats a 0s close time as "close
// once the tab has loaded". Those meanings stay; only values outside the range
// are rejected. A 0s reading delay is likewise real: start as soon as the
// search task ends.
export const SETTING_LIMITS: Record<NumericSetting, { min: number; max: number }> = {
    searches: { min: 1, max: 999 },
    timeout: { min: 0, max: 9999 },
    closeTime: { min: 0, max: 300 },
    readDelay: { min: 0, max: 600 },
    // Long enough to cover a slow cold start, short enough that the six-hour
    // check does not feel stalled.
    autoRunDelay: { min: 0, max: 600 },
    // 下限 3 秒：页面还没开始计时就关掉等于没访问。上限足够应付慢网络。
    offerLinger: { min: 3, max: 120 },
};

// 每日自动执行的时刻参数。单独一套范围表：它们的单位是小时，与上面那套
// 「秒 / 次数」的设置混在一起会让提示文案和校验都别扭。
export type HourSetting = 'autoStartHour' | 'autoIntervalHours';

export const HOUR_SETTING_LIMITS: Record<HourSetting, { min: number; max: number }> = {
    // 0 表示不限时段（静默窗口为空）。
    autoStartHour: { min: 0, max: 23 },
    autoIntervalHours: { min: 1, max: 24 },
};

export function clampHourSetting(kind: HourSetting, value: unknown): number {
    if (typeof value === 'number' && Number.isInteger(value)) {
        const { min, max } = HOUR_SETTING_LIMITS[kind];
        if (value >= min && value <= max) return value;
    }
    return DEFAULTS[kind];
}

// Whole integers only. A blank field, a decimal and anything outside the range
// are not a setting — the caller keeps the previous value.
// 输入框里允许的两种数字设置：以「秒 / 次数」计的，和以「小时」计的。
export type InputSetting = NumericSetting | HourSetting;

function limitsOf(kind: InputSetting): { min: number; max: number } {
    return kind in SETTING_LIMITS
        ? SETTING_LIMITS[kind as NumericSetting]
        : HOUR_SETTING_LIMITS[kind as HourSetting];
}

export function parseSettingInput(kind: InputSetting, raw: string): number | null {
    const text = raw.trim();
    if (!/^\d+$/.test(text)) return null;
    const value = Number(text);
    const { min, max } = limitsOf(kind);
    if (value < min || value > max) return null;
    return value;
}

// What a round actually runs. A missing or invalid stored value uses the
// default for that field; a valid short gap is kept as the user saved it.
export function clampSetting(kind: NumericSetting, value: unknown): number {
    if (typeof value === 'number' && Number.isInteger(value)) {
        const { min, max } = SETTING_LIMITS[kind];
        if (value >= min && value <= max) return value;
    }
    return DEFAULTS[kind];
}
