export const MAX_TIMER_MINUTES = 1440;

/** 自定义倒计时与计时预设允许的分钟数。 */
export function isValidCustomMinutes(minutes: number): boolean {
  return Number.isInteger(minutes) && minutes >= 1 && minutes <= MAX_TIMER_MINUTES;
}

/** 已保存的练习倒计时：0 表示不限时，其余与自定义范围一致。 */
export function isValidTimerLimit(minutes: number): boolean {
  return Number.isInteger(minutes) && minutes >= 0 && minutes <= MAX_TIMER_MINUTES;
}

export type CustomMinutesResult =
  | { ok: true; minutes: number }
  | { ok: false; message: string };

/**
 * 自定义分钟输入的严格解析：保留原始输入，不再静默删字符或四舍五入。
 * 只接受 1–1440 的十进制整数（不接受小数点、负号或空串）。
 */
export function parseCustomMinutes(raw: string | number): CustomMinutesResult {
  const text = String(raw).trim();
  if (!text) return { ok: false, message: "请输入分钟数" };
  if (!/^\d+$/.test(text)) return { ok: false, message: "请输入 1–1440 的整数" };
  const minutes = Number(text);
  if (!Number.isSafeInteger(minutes) || minutes < 1 || minutes > MAX_TIMER_MINUTES) {
    return { ok: false, message: `请输入 1–${MAX_TIMER_MINUTES} 之间的整数` };
  }
  return { ok: true, minutes };
}
