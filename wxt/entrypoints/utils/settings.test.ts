import { describe, expect, it } from 'vitest';
import { DEFAULTS, HOUR_SETTING_LIMITS, clampHourSetting, clampSetting, matchingSearchPreset, parseSettingInput } from './settings';

describe('parseSettingInput', () => {
  it('accepts an integer inside each range, including the documented zeros', () => {
    expect(parseSettingInput('searches', '1')).toBe(1);
    expect(parseSettingInput('searches', '999')).toBe(999);
    expect(parseSettingInput('timeout', '0')).toBe(0);
    expect(parseSettingInput('timeout', '5')).toBe(5);
    expect(parseSettingInput('closeTime', '0')).toBe(0);
    expect(parseSettingInput('closeTime', '300')).toBe(300);
    expect(parseSettingInput('readDelay', '0')).toBe(0);
    expect(parseSettingInput('readDelay', '600')).toBe(600);
  });

  it('rejects a blank, a decimal, a negative and an out-of-range value', () => {
    expect(parseSettingInput('searches', '')).toBeNull();
    expect(parseSettingInput('searches', '  ')).toBeNull();
    expect(parseSettingInput('timeout', '1.5')).toBeNull();
    expect(parseSettingInput('timeout', '-1')).toBeNull();
    expect(parseSettingInput('searches', '0')).toBeNull();
    expect(parseSettingInput('searches', '1000')).toBeNull();
    expect(parseSettingInput('timeout', '10000')).toBeNull();
    expect(parseSettingInput('closeTime', '301')).toBeNull();
    expect(parseSettingInput('readDelay', '601')).toBeNull();
    expect(parseSettingInput('readDelay', '-1')).toBeNull();
    expect(parseSettingInput('searches', 'abc')).toBeNull();
  });
});

describe('matchingSearchPreset', () => {
  it('highlights only an exact shortcut count', () => {
    expect(matchingSearchPreset(5)).toBe(5);
    expect(matchingSearchPreset(10)).toBe(10);
    expect(matchingSearchPreset(20)).toBe(20);
    expect(matchingSearchPreset(30)).toBeNull();
    expect(matchingSearchPreset(1)).toBeNull();
  });
});

describe('小时设置：开始时刻与检查间隔', () => {
    it('默认是 7 点开始、每 6 小时一次', () => {
        expect(DEFAULTS.autoStartHour).toBe(7);
        expect(DEFAULTS.autoIntervalHours).toBe(6);
    });

    it('开始时刻 0～23、间隔 1～24，越界的不接受', () => {
        expect(parseSettingInput('autoStartHour', '0')).toBe(0);
        expect(parseSettingInput('autoStartHour', '23')).toBe(23);
        expect(parseSettingInput('autoStartHour', '24')).toBeNull();
        expect(parseSettingInput('autoIntervalHours', '1')).toBe(1);
        expect(parseSettingInput('autoIntervalHours', '24')).toBe(24);
        expect(parseSettingInput('autoIntervalHours', '0')).toBeNull();
        expect(parseSettingInput('autoIntervalHours', '1.5')).toBeNull();
    });

    it('存的值越界或缺失时回到默认值', () => {
        expect(clampHourSetting('autoStartHour', 25)).toBe(7);
        expect(clampHourSetting('autoStartHour', -1)).toBe(7);
        expect(clampHourSetting('autoIntervalHours', 0)).toBe(6);
        expect(clampHourSetting('autoIntervalHours', undefined)).toBe(6);
        // 0 点开始是合法的：等于不限时段。
        expect(clampHourSetting('autoStartHour', 0)).toBe(0);
        expect(HOUR_SETTING_LIMITS.autoStartHour).toEqual({ min: 0, max: 23 });
    });
});

describe('clampSetting', () => {
  it('keeps a valid short gap instead of rewriting it', () => {
    expect(clampSetting('timeout', 0)).toBe(0);
    expect(clampSetting('timeout', 5)).toBe(5);
    expect(clampSetting('closeTime', 0)).toBe(0);
    expect(clampSetting('readDelay', 20)).toBe(20);
  });

  it('replaces a missing or invalid stored value with that field default', () => {
    expect(clampSetting('searches', null)).toBe(DEFAULTS.searches);
    expect(clampSetting('searches', Number.NaN)).toBe(DEFAULTS.searches);
    expect(clampSetting('searches', 1.5)).toBe(DEFAULTS.searches);
    expect(clampSetting('searches', -3)).toBe(DEFAULTS.searches);
    expect(clampSetting('searches', 5000)).toBe(DEFAULTS.searches);
    expect(clampSetting('timeout', '5')).toBe(DEFAULTS.timeout);
    expect(clampSetting('closeTime', 9999)).toBe(DEFAULTS.closeTime);
    expect(clampSetting('readDelay', 9999)).toBe(DEFAULTS.readDelay);
  });
});
