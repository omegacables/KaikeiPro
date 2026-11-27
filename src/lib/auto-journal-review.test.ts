import { describe, it, expect } from "vitest";
import { autoJournalNeedsReview } from "./auto-journal-review";

// 5-7 のカード明細「テストクラウド サーバー利用料 11,000」
const ok = {
  confidence: 0.9,
  lines: [
    { debit_amount: 10_000, credit_amount: 0 },
    { debit_amount: 1_000, credit_amount: 0 },
    { debit_amount: 0, credit_amount: 11_000 },
  ],
};

describe("autoJournalNeedsReview", () => {
  it("自信があり、貸借も明細の金額も合っていれば要確認にしない", () => {
    expect(autoJournalNeedsReview(ok, 11_000)).toBe(false);
    expect(autoJournalNeedsReview(ok, -11_000)).toBe(false); // 出金をマイナスで持つ明細
  });
  it("自信が低い・自信が無い・質問が残っているときは要確認", () => {
    expect(autoJournalNeedsReview({ ...ok, confidence: 0.6 }, 11_000)).toBe(true);
    expect(autoJournalNeedsReview({ ...ok, confidence: undefined }, 11_000)).toBe(true);
    expect(autoJournalNeedsReview({ ...ok, question: "何の支払いですか？" }, 11_000)).toBe(true);
  });
  it("貸借が合わない・明細の金額と合わないときは要確認", () => {
    expect(autoJournalNeedsReview({ ...ok, lines: [ok.lines[0], ok.lines[2]] }, 11_000)).toBe(true);
    expect(autoJournalNeedsReview(ok, 12_000)).toBe(true);
  });
});
