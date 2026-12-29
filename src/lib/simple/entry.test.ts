import { describe, it, expect } from "vitest";
import { PURPOSES, buildEntryLines, defaultTaxChoice, entryProblem, methodsOf, type SimpleEntryInput } from "./entry";

const base: SimpleEntryInput = { kind: "out", date: "2026-12-29", amount: 1100, account: "消耗品費", method: "cash", tax: "10", memo: "" };
const short = (i: Partial<SimpleEntryInput>, split = true, entity: "individual" | "corporation" = "corporation") =>
  buildEntryLines({ ...base, ...i }, entity, split).map((l) => [l.account, l.debit, l.credit, l.taxCategory]);

describe("かんたんな入力から仕訳を作る", () => {
  it("使ったお金は、消費税を分けて借方に入れる", () => {
    expect(short({})).toEqual([["消耗品費", 1000, 0, "purchase_10"], ["仮払消費税", 100, 0, null], ["現金", 0, 1100, null]]);
    expect(short({ amount: 1080, tax: "8", account: "会議費" })[0]).toEqual(["会議費", 1000, 0, "purchase_08_reduced"]);
  });
  it("入ったお金は、消費税を分けて貸方に入れる", () => {
    expect(short({ kind: "in", account: "売上高", method: "bank", amount: 11000 })).toEqual([
      ["普通預金", 11000, 0, null],
      ["売上高", 0, 10000, "sales_10"],
      ["仮受消費税", 0, 1000, null],
    ]);
  });
  it("税込経理の会社では分けない", () => {
    expect(short({}, false)).toEqual([["消耗品費", 1100, 0, "purchase_10"], ["現金", 0, 1100, null]]);
  });
  it("消費税がかからないもの", () => {
    expect(short({ account: "保険料", tax: defaultTaxChoice("out", "保険料") })).toEqual([["保険料", 1100, 0, "purchase_exempt"], ["現金", 0, 1100, null]]);
    expect(short({ account: "消耗品費", tax: "none" })[0][3]).toBe("purchase_out_of_scope");
  });
  it("立て替えは、法人なら役員借入金・個人なら事業主借", () => {
    expect(short({ method: "own" }).at(-1)![0]).toBe("役員借入金");
    expect(short({ method: "own" }, true, "individual").at(-1)![0]).toBe("事業主借");
  });
  it("どの組み合わせでも貸借が合う", () => {
    for (const kind of ["out", "in"] as const)
      for (const p of PURPOSES[kind])
        for (const m of methodsOf(kind, "corporation"))
          for (const tax of ["10", "8", "none"] as const) {
            const ls = buildEntryLines({ ...base, kind, account: p.account, method: m.key, tax, amount: 12345 }, "corporation", true);
            expect(ls.reduce((s, l) => s + l.debit - l.credit, 0)).toBe(0);
          }
  });
  it("足りない所を言う", () => {
    expect(entryProblem(base, "corporation")).toBeNull();
    expect(entryProblem({ ...base, amount: 0 }, "corporation")).toMatch("金額");
    expect(entryProblem({ ...base, account: "売上高" }, "corporation")).toMatch("使いみち");
    expect(entryProblem({ ...base, method: "x" }, "corporation")).toMatch("支払い方");
  });
});
