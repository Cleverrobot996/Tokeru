export const MAX_TIMER_MINUTES = 1440;

/** 自定义倒计时与计时预设允许的分钟数。 */
export function isValidCustomMinutes(minutes: number): boolean {
  return Number.isInteger(minutes) && minutes >= 1 && minutes <= MAX_TIMER_MINUTES;
}

/** 已保存的练习倒计时：0 表示不限时，其余与自定义范围一致。 */
export function isValidTimerLimit(minutes: number): boolean {
  return Number.isInteger(minutes) && minutes >= 0 && minutes <= MAX_TIMER_MINUTES;
}
