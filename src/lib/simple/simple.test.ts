import { describe, it, expect } from "vitest";
import { SIMPLE_MENU, activeSimpleMenu, simpleHref } from "./menu";
import { buildTodayTasks, describeEntry, taxItemsFor, withoutTaxAccounts, type SimpleWork } from "./tasks";

const none: SimpleWork = { unread: 0, reviewJournals: 0, receipts: 0, statementLines: 0, assets: 0, overdueInvoices: 0, tax: [] };

describe("今日やること", () => {
  it("件数のあるものだけを出す", () => {
    expect(buildTodayTasks(none, [])).toEqual([]);
    const t = buildTodayTasks({ ...none, reviewJournals: 86, receipts: 18 }, []);
    expect(t.map((x) => [x.key, x.count, x.done])).toEqual([["reviewJournals", 86, false], ["receipts", 18, false]]);
  });

  it("今日出していたものが 0 件になったら完了。残っている間は完了にしない", () => {
    expect(buildTodayTasks(none, ["reviewJournals"])).toMatchObject([{ key: "reviewJournals", done: true }]);
    expect(buildTodayTasks({ ...none, reviewJournals: 1 }, ["reviewJournals"])).toMatchObject([{ done: false, count: 1 }]);
  });

  it("期限は14日以内だけ", () => {
    const item = (id: string, daysUntil: number) => ({ id, title: "申告・納付期限", date: "2027-01-04", daysUntil, kind: "filing" as const });
    const t = buildTodayTasks({ ...none, tax: [item("a", 0), item("b", 14), item("c", 15)] }, []);
    expect(t.map((x) => x.note)).toEqual(["今日まで", "あと14日"]);
  });
});

describe("会社の区分に合わない期限", () => {
  const items = [
    { title: "申告・納付期限", kind: "filing" as const },
    { title: "所得税 確定申告 期限", kind: "fixed" as const },
    { title: "個人事業者 消費税 確定申告 期限", kind: "fixed" as const },
    { title: "償却資産申告 期限", kind: "fixed" as const },
  ];
  it("法人には個人の確定申告を出さず、個人には期末から2か月の期限を出さない", () => {
    expect(taxItemsFor(items, "corporation").map((i) => i.title)).toEqual(["申告・納付期限", "償却資産申告 期限"]);
    expect(taxItemsFor(items, "individual").map((i) => i.title)).toEqual(items.slice(1).map((i) => i.title));
    expect(taxItemsFor(items, null)).toHaveLength(4);
  });
});

describe("仕訳の言い表し方", () => {
  it("消費税の行の科目は出さない", () => {
    expect(withoutTaxAccounts("消耗品費・仮払消費税")).toBe("消耗品費");
    expect(withoutTaxAccounts("仮払消費税")).toBe("仮払消費税");
  });
  it("使ったお金・入ったお金・お金の移動", () => {
    expect(describeEntry({ debit: "消耗品費", credit: "普通預金", debitType: "expenses", creditType: "assets" }).kind).toBe("out");
    expect(describeEntry({ debit: "売掛金", credit: "売上高", debitType: "assets", creditType: "revenue" }).kind).toBe("in");
    expect(describeEntry({ debit: "普通預金", credit: "売掛金", debitType: "assets", creditType: "assets" })).toMatchObject({
      kind: "move",
      parts: [{ value: "売掛金" }, { value: "普通預金" }],
    });
  });
});

describe("メニュー", () => {
  it("どの項目も、開いた先でその項目が選ばれた状態になる", () => {
    for (const item of SIMPLE_MENU.flatMap((g) => g.items)) {
      const url = new URL(simpleHref(item.path, "c1"), "http://x");
      expect(activeSimpleMenu(url.pathname, url.searchParams.get("tab")), item.label).toBe(item.key);
    }
  });
});
