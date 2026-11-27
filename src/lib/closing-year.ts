/**
 * 決算の画面で最初に開く会計年度（純粋関数）。
 *
 * 決算をするのは、期末が過ぎたのにまだ締めていない年度（多くは前期）。
 * そういう年度があれば、そのうち新しいものを開く。無ければ今日を含む年度、それも無ければいちばん新しい年度。
 * 締めた年度も一覧には残し、前期・翌期で行き来できる（ロック解除のため）。
 */
export type ClosingYearRow = { id: string; start_date: string; end_date: string; status: string };

/**
 * 期末が過ぎたのにまだ締めていない年度のうち、新しいもの。無ければ null。
 * 決算処理の画面だけでなく、固定資産・貸倒引当金・消費税・法人税などの決算の画面でも同じ決め方で開く。
 * 画面ごとに開く年度が違うと、前期の決算をしているつもりで今の期の仕訳を作ってしまうため。
 */
export function pickPendingClosingYear<T extends Omit<ClosingYearRow, "id">>(rows: T[], today: string): T | null {
  const pending = rows
    .filter((r) => r.status !== "locked" && r.end_date < today)
    .sort((a, b) => a.start_date.localeCompare(b.start_date));
  return pending[pending.length - 1] ?? null;
}

export function pickDefaultClosingYear<T extends ClosingYearRow>(rows: T[], today: string): T | null {
  if (rows.length === 0) return null;
  const pending = pickPendingClosingYear(rows, today);
  if (pending) return pending;
  const sorted = [...rows].sort((a, b) => a.start_date.localeCompare(b.start_date));
  return sorted.find((r) => r.start_date <= today && today <= r.end_date) ?? sorted[sorted.length - 1];
}
