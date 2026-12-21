import { describe, it, expect } from "vitest";
import { lastMonths, monthlyIncome, niceTicks, rangeLabel, shiftMonth } from "./monthly-income";

const l = (entryId: string, date: string, type: string, debit: number, credit: number, needsReview = false) => ({ entryId, date, type, debit, credit, needsReview });

describe("今月の収支", () => {
  it("年をまたいで、今月までの6か月", () => {
    expect(lastMonths("2026-12-21", 6)).toEqual(["2026-07", "2026-08", "2026-09", "2026-10", "2026-11", "2026-12"]);
    expect(lastMonths("2026-02-01", 3)).toEqual(["2025-12", "2026-01", "2026-02"]);
  });
  it("収益と費用を月ごとに足す。返金は引く。資産・負債の行は数えない。要確認は入れずに件数だけ", () => {
    const r = monthlyIncome(["2026-11", "2026-12"], [
      l("a", "2026-12-01", "revenue", 0, 300000),
      l("a", "2026-12-01", "assets", 330000, 0),
      l("a", "2026-12-01", "liabilities", 0, 30000),
      l("b", "2026-12-05", "expenses", 50000, 0),
      l("c", "2026-12-06", "revenue", 10000, 0),
      l("d", "2026-12-07", "expenses", 99999, 0, true),
      l("e", "2026-10-31", "revenue", 0, 1),
    ]);
    expect(r[1]).toEqual({ month: "2026-12", label: "12月", income: 290000, expense: 50000, entries: 3, review: 1 });
    expect(r[0]).toMatchObject({ income: 0, expense: 0, entries: 0 });
  });
  it("目盛りはきりのよい数", () => {
    expect(niceTicks(1_450_000)).toEqual([0, 500_000, 1_000_000, 1_500_000]);
    expect(niceTicks(11_440_300)).toEqual([0, 5_000_000, 10_000_000, 15_000_000]);
    expect(niceTicks(0)).toEqual([]);
    for (const n of [7, 999, 123_456, 98_765_432]) expect(niceTicks(n).at(-1)!).toBeGreaterThanOrEqual(n);
  });
});

describe("さかのぼって見る期間", () => {
  it("年をまたいで月をずらす", () => {
    expect(shiftMonth("2026-12", -6)).toBe("2026-06");
    expect(shiftMonth("2026-06", -6)).toBe("2025-12");
    expect(shiftMonth("2025-11", 12)).toBe("2026-11");
  });
  it("期間の名前。年をまたぐときだけ、後ろにも年を付ける", () => {
    expect(rangeLabel(lastMonths("2026-12-01", 6))).toBe("2026年7月〜12月");
    expect(rangeLabel(lastMonths("2026-06-01", 12))).toBe("2025年7月〜2026年6月");
  });
});
