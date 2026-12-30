import { describe, expect, it } from "vitest";
import { checkPendingLines, entryLabel, type BookEntry, type PendingLine } from "./statement-review";

const line = (id: string, date: string | null, amount: number, over: Partial<PendingLine> = {}): PendingLine => ({
  id,
  date,
  amount,
  direction: amount >= 0 ? "deposit" : "withdrawal",
  card: false,
  note: null,
  ...over,
});
const paid = (id: string, date: string, amount: number, description = id, account = "普通預金"): BookEntry => ({
  id,
  date,
  description,
  lines: [
    { accountCode: "7000", accountName: "支払手数料", debit: amount, credit: 0, taxCategory: null, subAccount: null },
    { accountCode: "1120", accountName: account, debit: 0, credit: amount, taxCategory: null, subAccount: null },
  ],
});
const none = new Set<string>();

describe("checkPendingLines", () => {
  it("同じ日・同じ金額の仕訳が行と同じ数だけあれば、1対1で組む", () => {
    const r = checkPendingLines([line("a", "2026-10-23", -229), line("b", "2026-10-23", -229)], [paid("x", "2026-10-23", 229), paid("y", "2026-10-23", 229)], none);
    const ids = ["a", "b"].map((k) => {
      const c = r.get(k)!;
      return c.kind === "booked" ? c.entry.id : c.kind;
    });
    expect(ids.sort()).toEqual(["x", "y"]);
  });

  it("仕訳のほうが少なければ、どれが残りか決めずに人に聞く", () => {
    const r = checkPendingLines([line("a", "2026-10-23", -110_000), line("b", "2026-10-23", -110_000)], [paid("x", "2026-10-23", 110_000)], none);
    expect(r.get("a")).toMatchObject({ kind: "maybe", reason: "sameDay" });
    expect(r.get("b")).toMatchObject({ kind: "maybe", reason: "sameDay" });
  });

  it("ほかの明細の行とつながっている仕訳は、入力済みに数えない", () => {
    const r = checkPendingLines([line("a", "2024-03-18", -160)], [paid("x", "2024-03-18", 160)], new Set(["x"]));
    expect(r.get("a")).toMatchObject({ kind: "maybe", reason: "sameDay" });
  });

  it("入金と出金を取り違えない", () => {
    expect(checkPendingLines([line("a", "2026-10-23", 229)], [paid("x", "2026-10-23", 229)], none).get("a")?.kind).toBe("new");
  });

  it("数日ずれた同じ金額の仕訳（給与など）は、候補として見せる", () => {
    const pay = ["花子", "次郎", "一郎"].map((n) => paid(n, "2026-10-25", 123_400, `2026-10 給与 ${n}`));
    const stale = "同じ日・同じ金額の仕訳がもうあります（給料手当）。別の取引なら、この行を選んで仕訳にしてください";
    const r = checkPendingLines([1, 2, 3].map((i) => line(`l${i}`, "2026-10-23", -123_400, { note: stale })), pay, none);
    for (const id of ["l1", "l2", "l3"]) expect(r.get(id)).toMatchObject({ kind: "maybe", reason: "nearDay", entries: [{}, {}, {}] });
    expect(checkPendingLines([line("a", "2026-10-19", -123_400)], pay, none).get("a")?.kind).toBe("new");
  });

  it("同じ日に合う仕訳は、別の日の行の候補に出さない", () => {
    const r = checkPendingLines([line("a", "2026-10-23", -229), line("b", "2026-10-24", -229)], [paid("x", "2026-10-24", 229)], none);
    expect(r.get("b")?.kind).toBe("booked");
    expect(r.get("a")?.kind).toBe("new");
  });

  it("何本かの合計と合えば、候補として見せる", () => {
    const r = checkPendingLines([line("a", "2026-03-25", -470_000)], [paid("花子", "2026-03-25", 230_000), paid("次郎", "2026-03-25", 240_000)], none);
    expect(r.get("a")).toMatchObject({ kind: "maybe", reason: "sum" });
  });

  it("今の帳簿に無ければ、取り込んだときの「もうあります」は出さない。ほかの理由は残す", () => {
    const r = checkPendingLines(
      [line("a", "2026-10-23", -500, { note: "同じ日・同じ金額の仕訳がもうあります（給料手当）。" }), line("b", "2026-10-24", -600, { note: "作った仕訳が削除されました" })],
      [],
      none
    );
    expect(r.get("a")).toEqual({ kind: "new", note: null });
    expect(r.get("b")).toEqual({ kind: "new", note: "作った仕訳が削除されました" });
  });

  it("日付か金額が無い行は、読み取れていない行にする", () => {
    const r = checkPendingLines([line("a", null, -500), line("b", "2024-05-15", 0)], [], none);
    expect([r.get("a")?.kind, r.get("b")?.kind]).toEqual(["unreadable", "unreadable"]);
  });

  it("カードの明細は未払金の行とくらべる", () => {
    const card = line("a", "2026-10-05", -3_000, { card: true });
    expect(checkPendingLines([card], [paid("x", "2026-10-05", 3_000)], none).get("a")?.kind).toBe("new");
    expect(checkPendingLines([card], [paid("x", "2026-10-05", 3_000, "x", "未払金")], none).get("a")?.kind).toBe("booked");
  });
});

it("摘要が空の仕訳は、科目の名前で呼ぶ", () => {
  expect(entryLabel(paid("x", "2026-10-30", 11_000, ""))).toBe("支払手数料");
});
