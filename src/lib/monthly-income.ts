/**
 * ダッシュボードの「今月の収支」の計算（純粋関数）。
 * 収入＝収益の科目（売上高・受取利息など）、支出＝費用の科目（仕入・給料・家賃・減価償却など）。
 * 試算表と同じく、要確認の仕訳は入れない（件数だけ知らせる）。
 */

export type MonthIncome = {
  /** YYYY-MM */
  month: string;
  label: string;
  income: number;
  expense: number;
  /** その月の、集計に入れた仕訳の数・要確認のため入れていない仕訳の数 */
  entries: number;
  review: number;
};

/** 今日を含む月までの n か月（古い順） */
export function lastMonths(today: string, n: number): string[] {
  const [y, m] = today.split("-").map(Number);
  return Array.from({ length: n }, (_, i) => {
    const d = new Date(Date.UTC(y, m - 1 - (n - 1 - i), 1));
    return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
  });
}

/** 一度に見せる月の数 */
export const INCOME_SPANS = [6, 12] as const;
export type IncomeSpan = (typeof INCOME_SPANS)[number];

/** YYYY-MM を n か月ずらす */
export function shiftMonth(month: string, n: number): string {
  const [y, m] = month.split("-").map(Number);
  const d = new Date(Date.UTC(y, m - 1 + n, 1));
  return `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}`;
}

/** 月の並びの期間。同じ年なら後ろの年は省く（2026年7月〜12月） */
export function rangeLabel(months: string[]): string {
  const [a, b] = [months[0], months[months.length - 1]];
  const m = (s: string) => `${Number(s.slice(5))}月`;
  return `${a.slice(0, 4)}年${m(a)}〜${a.slice(0, 4) === b.slice(0, 4) ? "" : `${b.slice(0, 4)}年`}${m(b)}`;
}

export type IncomeLine = { entryId: string; date: string; type: string; debit: number; credit: number; needsReview: boolean };

export function monthlyIncome(months: string[], lines: IncomeLine[]): MonthIncome[] {
  const out = new Map(months.map((m) => [m, { month: m, label: `${Number(m.slice(5))}月`, income: 0, expense: 0, entries: 0, review: 0 }]));
  const seen = new Set<string>();
  for (const l of lines) {
    const row = out.get(l.date.slice(0, 7));
    if (!row) continue;
    if (!seen.has(l.entryId)) {
      seen.add(l.entryId);
      if (l.needsReview) row.review++;
      else row.entries++;
    }
    if (l.needsReview) continue;
    if (l.type === "revenue") row.income += l.credit - l.debit;
    else if (l.type === "expenses") row.expense += l.debit - l.credit;
  }
  return months.map((m) => out.get(m)!);
}

/** グラフの縦の目盛り。きりのよい数で4つ前後に区切る（すべて0なら空） */
export function niceTicks(max: number): number[] {
  if (max <= 0) return [];
  const raw = max / 4;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((k) => k * mag).find((s) => s >= raw) ?? 10 * mag;
  const top = Math.ceil(max / step);
  return Array.from({ length: top + 1 }, (_, i) => Math.round(i * step));
}
