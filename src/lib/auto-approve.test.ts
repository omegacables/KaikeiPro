import { describe, it, expect } from "vitest";
import { cleanQuestion, documentReviewReasons, decideStatementRow } from "./auto-approve";

describe("cleanQuestion", () => {
  it("「null」「なし」という文字は質問なしとみなす", () => {
    for (const q of [null, undefined, "", " null ", "なし", "特になし。", "None"]) expect(cleanQuestion(q)).toBeNull();
    expect(cleanQuestion("どなたと何名でしたか？")).toBe("どなたと何名でしたか？");
  });
});

const good = { date: "2026-12-01", amount_total: 1280, confidence: 0.95, legibility: "clear" as const };

describe("documentReviewReasons", () => {
  it("はっきり読める書類は、人に聞かない", () => {
    expect(documentReviewReasons(good)).toEqual([]);
    expect(documentReviewReasons({ ...good, handwritten: false, possible_duplicate: false })).toEqual([]);
  });
  it("ぼやけ・くすみ・読めない・自信が低い", () => {
    expect(documentReviewReasons({ ...good, legibility: "partly_unclear" })).toEqual(["unclear"]);
    expect(documentReviewReasons({ ...good, legibility: "unreadable" })).toEqual(["unreadable"]);
    expect(documentReviewReasons({ ...good, confidence: 0.5 })).toEqual(["unclear"]);
  });
  it("手書き・重複の疑い・写真の枚数が合わない・日付や金額が無い", () => {
    expect(documentReviewReasons({ ...good, handwritten: true })).toEqual(["handwritten"]);
    expect(documentReviewReasons({ ...good, possible_duplicate: true })).toEqual(["duplicate"]);
    expect(documentReviewReasons({ ...good, count_check: { seen: 5, read: 4 } })).toEqual(["count"]);
    expect(documentReviewReasons({ ...good, date: null })).toEqual(["missing"]);
    expect(documentReviewReasons({ ...good, amount_total: 0 })).toEqual(["missing"]);
    expect(documentReviewReasons(null)).toEqual(["unreadable"]);
  });
});

describe("decideStatementRow", () => {
  it("自信があれば確認済、低ければ聞く", () => {
    expect(decideStatementRow({ confidence: 0.9, problem: null, alreadyBooked: null })).toBe("confirm");
    expect(decideStatementRow({ confidence: 0.4, problem: null, alreadyBooked: null })).toBe("review");
  });
  it("合わない行・もう帳簿にありそうな行は仕訳を作らない（人が選んで作るときは作る）", () => {
    expect(decideStatementRow({ confidence: 0.9, problem: "合いません", alreadyBooked: null }, true)).toBe("hold");
    expect(decideStatementRow({ confidence: 0.9, problem: null, alreadyBooked: { date: "x" } })).toBe("hold");
    expect(decideStatementRow({ confidence: 0.9, problem: null, alreadyBooked: { date: "x" } }, true)).toBe("confirm");
  });
});
