/** Local study dates change at 06:00 in Korea (21:00 UTC the previous day). */
export function studyDayKey(at: string | number): string {
  const ms = typeof at === "string" ? Date.parse(at) : at;
  return new Date(ms + 3 * 3_600_000).toISOString().slice(0, 10);
}

export function studyDayStartMs(day: string): number {
  return Date.parse(day + "T06:00:00+09:00");
}
