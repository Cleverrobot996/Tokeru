import { describe, expect, it } from "vitest";
import { isValidCustomMinutes, isValidTimerLimit, MAX_TIMER_MINUTES } from "./timer";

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
