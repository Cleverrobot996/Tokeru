import { describe, expect, it } from "vitest";
import { isValidCustomMinutes, isValidTimerLimit, MAX_TIMER_MINUTES, parseCustomMinutes } from "./timer";

describe("计时范围", () => {
  it("自定义分钟覆盖 600、601、900、1440，且上限为 1440", () => {
    expect(MAX_TIMER_MINUTES).toBe(1440);
    for (const m of [1, 30, 600, 601, 900, 1440]) expect(isValidCustomMinutes(m)).toBe(true);
    for (const m of [-1, 0, 1441, 600.5, Number.NaN]) expect(isValidCustomMinutes(m)).toBe(false);
  });

  it("已保存计时允许 0 表示不限时，其余与自定义范围一致", () => {
    for (const m of [0, 600, 601, 900, 1440]) expect(isValidTimerLimit(m)).toBe(true);
    for (const m of [-1, 1441, 900.5, Number.NaN]) expect(isValidTimerLimit(m)).toBe(false);
  });
});

describe("自定义分钟原始输入", () => {
  it("保留输入语义：1.5、负数、空白、1441 非法，1 与 1440 合法", () => {
    for (const bad of ["1.5", "-5", "", "   ", "1441", "0", "1e3", "30分钟"]) {
      const parsed = parseCustomMinutes(bad);
      expect(parsed.ok).toBe(false);
      if (!parsed.ok) expect(parsed.message.length).toBeGreaterThan(0);
    }
    expect(parseCustomMinutes("1")).toEqual({ ok: true, minutes: 1 });
    expect(parseCustomMinutes(" 1440 ")).toEqual({ ok: true, minutes: 1440 });
    expect(parseCustomMinutes("030")).toEqual({ ok: true, minutes: 30 });
  });
});
