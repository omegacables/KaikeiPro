import { describe, it, expect } from "vitest";
import { compareLines, timeInText, summarizeStatement, statementState, statementTitle, statementPeriod } from "./statement-lines";

const a = { date: "2023-09-01", amount: 4906, balance: null, dateText: "2023/09/01 11:40:27" };

describe("compareLines", () => {
  it("時刻が同じなら、残高が画面の切れ目で欠けていても同じ取引", () => {
    expect(compareLines(a, { ...a, balance: 146458 })).toBe("same");
  });
  it("同じ日・同じ金額でも、時刻が違えば別の取引", () => {
    expect(compareLines(a, { ...a, dateText: "2023/09/01 20:38:06" })).toBe("different");
  });
  it("時刻が無ければ残高で見分ける。どちらも無ければ分からない", () => {
    const b = { date: "2023-09-01", amount: -500, balance: 1000, dateText: "23-09-01" };
    expect(compareLines(b, { ...b })).toBe("same");
    expect(compareLines(b, { ...b, balance: 500 })).toBe("different");
    expect(compareLines(b, { ...b, balance: null })).toBe("unknown");
  });
  it("日付か金額（入金・出金の向きも）が違えば別", () => {
    expect(compareLines(a, { ...a, amount: -4906 })).toBe("different");
    expect(compareLines(a, { ...a, date: "2023-09-02" })).toBe("different");
    expect(compareLines({ ...a, date: null }, a)).toBe("unknown");
  });
});

describe("timeInText", () => {
  it("時刻だけを取り出す", () => {
    expect(timeInText("2023/09/01 9:05")).toBe("09:05");
    expect(timeInText("2023/09/01 09:05:33")).toBe("09:05:33");
    expect(timeInText("26-03-02")).toBeNull();
    expect(timeInText(null)).toBeNull();
  });
});

describe("明細書のまとめ", () => {
  const lines = [
    { line_date: "2023-09-19", amount: 29700, status: "journalized" as const },
    { line_date: "2023-09-13", amount: -330000, status: "journalized" as const },
    { line_date: "2023-09-01", amount: 4906, status: "ignored" as const },
  ];
  it("期間と入金・出金の合計", () => {
    const s = summarizeStatement(lines);
    expect(s).toMatchObject({ from: "2023-09-01", to: "2023-09-19", count: 3, deposit: 34606, withdrawal: 330000, journalized: 2, ignored: 1 });
    expect(statementPeriod(s)).toBe("2023/09/01〜2023/09/19");
  });
  it("全部片づいていれば done、残りや確かめる行があれば review", () => {
    expect(statementState(summarizeStatement(lines))).toBe("done");
    expect(statementState(summarizeStatement([...lines, { line_date: "2023-09-20", amount: 1, status: "pending" }]))).toBe("review");
    expect(statementState(summarizeStatement([{ ...lines[0], needs_review: true }]))).toBe("review");
    expect(statementState(summarizeStatement([]))).toBe("none");
  });
  it("名前", () => {
    expect(statementTitle("bank", "三井住友銀行")).toBe("三井住友銀行の明細");
    expect(statementTitle("bank", null)).toBe("銀行明細");
    expect(statementTitle(undefined)).toBe("明細書");
  });
});
