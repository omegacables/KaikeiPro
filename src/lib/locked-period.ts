/** 締めた会計年度の期間 */
export type LockedPeriod = { startDate: string; endDate: string };

/** その日付が締めた会計年度に入るか（日付は YYYY-MM-DD） */
export function isInLockedPeriod(date: string, periods: LockedPeriod[]): boolean {
  return periods.some((p) => p.startDate <= date && date <= p.endDate);
}

/** 締めた年度の仕訳に出す案内 */
export function lockedEntryMessage(date: string, periods: LockedPeriod[]): string | null {
  const p = periods.find((x) => x.startDate <= date && date <= x.endDate);
  if (!p) return null;
  return `この仕訳は締めた会計年度（${p.startDate} 〜 ${p.endDate}）に入っているため、修正・削除できません。直すときは「決算 → 決算処理」で年度のロックを解除してください。`;
}
