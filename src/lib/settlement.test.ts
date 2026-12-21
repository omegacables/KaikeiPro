import { describe, expect, it } from "vitest";
import { docAccountLine, findPairs, inWindow, moneySide, pairKind, sameName, unresolvedPairs, type DocItem, type MoneyItem, type SettleLine } from "./settlement";

const L = (accountName: string, debit: number, credit: number): SettleLine => ({ accountId: accountName, accountName, debit, credit, subAccountId: null });
const money = (p: Partial<MoneyItem> = {}): MoneyItem => ({ id: "m1", kind: "entry", source: "bank", date: "2026-12-25", amount: 11000, direction: "out", text: "振込 カ)アオバコウギョウ", partnerId: null, ...p });
const doc = (p: Partial<DocItem> = {}): DocItem => ({ id: "d1", date: "2026-11-30", dueDate: "2026-12-31", remaining: 11000, direction: "out", names: ["株式会社アオバコウギョウ"], partnerId: null, account: L("未払金", 0, 11000), paidBy: "bank_transfer", ...p });
const byName = (m: MoneyItem, d: DocItem) => sameName(m.text, d.names);

describe("docAccountLine", () => {
  it("未払金・買掛金・売掛金・預金の行を選ぶ。源泉の預り金は選ばない", () => {
    expect(docAccountLine([L("外注費", 10000, 0), L("預り金", 0, 1021), L("未払金", 0, 8979)], "out")?.credit).toBe(8979);
    expect(docAccountLine([L("売掛金", 11000, 0), L("売上高", 0, 11000)], "in")?.accountName).toBe("売掛金");
  });
  it("お金の側が2行あれば決めない", () => {
    expect(docAccountLine([L("消耗品費", 3000, 0), L("現金", 0, 1000), L("未払金", 0, 2000)], "out")).toBeNull();
  });
});

describe("moneySide", () => {
  it("税抜経理（費用と仮払消費税）の出金", () => {
    const s = moneySide([L("外注費", 10000, 0), L("仮払消費税", 1000, 0), L("普通預金", 0, 11000)], "bank");
    expect(s).toMatchObject({ direction: "out", amount: 11000 });
    expect(s?.others).toHaveLength(2);
  });
  it("カードの利用は未払金の側を見る", () => {
    expect(moneySide([L("消耗品費", 3300, 0), L("未払金", 0, 3300)], "card")).toMatchObject({ direction: "out", amount: 3300 });
  });
  it("給与・借入・現金の引き出し・源泉を引いた振込は使わない", () => {
    expect(moneySide([L("役員報酬", 200000, 0), L("普通預金", 0, 200000)], "bank")).toBeNull();
    expect(moneySide([L("現金", 50000, 0), L("普通預金", 0, 50000)], "bank")).toBeNull();
    expect(moneySide([L("普通預金", 1000000, 0), L("長期借入金", 0, 1000000)], "bank")).toBeNull();
    expect(moneySide([L("外注費", 10000, 0), L("仮受金", 0, 1021), L("普通預金", 0, 8979)], "bank")).toBeNull();
  });
});

describe("pairKind", () => {
  it("通帳と未払いの請求書は消し込む。カード払いの領収書とは組まない", () => {
    expect(pairKind(money(), doc())).toBe("settle");
    expect(pairKind(money(), doc({ paidBy: "card" }))).toBeNull();
  });
  it("カード明細とカード払いの領収書は、同じ取引", () => {
    expect(pairKind(money({ source: "card" }), doc({ paidBy: "card" }))).toBe("same");
  });
  it("振込済みの領収書と通帳は、同じ取引", () => {
    expect(pairKind(money(), doc({ account: L("普通預金", 0, 11000) }))).toBe("same");
  });
  it("入金と支払いは組まない", () => {
    expect(pairKind(money({ direction: "in" }), doc())).toBeNull();
  });
});

describe("inWindow", () => {
  it("書類より先の支払い（前払い）も消し込める", () => {
    expect(inWindow("settle", money({ date: "2026-11-10" }), doc())).toBe(true);
    expect(inWindow("settle", money({ date: "2026-08-10" }), doc())).toBe(false);
  });
});

describe("sameName", () => {
  it("カナの表記のゆれを同じとみなし、漢字とカナは分からないとする", () => {
    expect(sameName("振込 ｶ)ｱｵﾊﾞｺｳｷﾞﾖｳ", ["株式会社アオバコウギョウ"])).toBe(true);
    expect(sameName("振込 カ)アオバコウギヨウ", ["株式会社あおば工業"])).toBeNull();
    expect(sameName("カ)アオバコウギヨウ", ["株式会社あおば工業", "カ)アオバコウギヨウ"])).toBe(true);
  });
  it("名前が空・1文字のときは決めない", () => {
    expect(sameName("振込", ["株式会社アオバ"])).toBeNull();
  });
});

describe("findPairs", () => {
  it("名前まで同じなら確か、金額だけなら候補", () => {
    expect(findPairs([money()], [doc()], byName)).toEqual([{ moneyId: "m1", docId: "d1", kind: "settle", sure: true, fee: 0 }]);
    expect(findPairs([money()], [doc({ names: ["株式会社青葉工業"] })], byName)[0].sure).toBe(false);
  });
  it("違う相手と分かっていれば出さない・金額が違えば出さない", () => {
    expect(findPairs([money()], [doc()], () => false)).toEqual([]);
    expect(findPairs([money({ amount: 10560 })], [doc()], byName)).toEqual([]);
  });
  it("毎月同じ額の請求書は、期限の近いものから1つずつ組む", () => {
    const docs = [doc({ id: "d10", date: "2026-10-31", dueDate: "2026-11-30" }), doc({ id: "d11" })];
    const pairs = findPairs([money({ id: "nov", date: "2026-11-30" }), money({ id: "dec", date: "2026-12-30" })], docs, byName);
    expect(new Map(pairs.map((p) => [p.moneyId, p.docId]))).toEqual(new Map([["nov", "d10"], ["dec", "d11"]]));
  });
  it("現金の領収書は、名前が同じときだけ候補（自動にはしない）", () => {
    const cash = doc({ account: L("現金", 0, 11000), date: "2026-12-24" });
    expect(findPairs([money()], [cash], byName)[0]).toMatchObject({ kind: "same", sure: false });
    expect(findPairs([money()], [{ ...cash, names: ["別の店"] }], byName)).toEqual([]);
  });
});

describe("振込手数料が引かれた入金", () => {
  const invoice = (p: Partial<DocItem> = {}) => doc({ direction: "in", remaining: 22000, account: L("売掛金", 22000, 0), ...p });
  const deposit = (amount: number, p: Partial<MoneyItem> = {}) => money({ direction: "in", amount, ...p });

  it("名前が同じなら、手数料の分だけ少ない入金も確かな組にする", () => {
    expect(findPairs([deposit(21560)], [invoice()], byName)).toEqual([{ moneyId: "m1", docId: "d1", kind: "settle", sure: true, fee: 440 }]);
    expect(findPairs([deposit(21771)], [invoice()], byName)[0]).toMatchObject({ sure: true, fee: 229 });
  });
  it("差が大きい・入金のほうが多い・支払いの側は、手数料とみなさない", () => {
    expect(findPairs([deposit(20800)], [invoice()], byName)).toEqual([]);
    expect(findPairs([deposit(22440)], [invoice()], byName)).toEqual([]);
    expect(findPairs([money({ amount: 10560 })], [doc()], byName)).toEqual([]);
  });
  it("名前が分からないときは、手数料によくある額の差だけ候補に出す", () => {
    expect(findPairs([deposit(21560)], [invoice({ names: ["株式会社青葉工業"] })], byName)[0]).toMatchObject({ sure: false, fee: 440 });
    expect(findPairs([deposit(21563)], [invoice({ names: ["株式会社青葉工業"] })], byName)).toEqual([]);
  });
  it("ぴったりの請求書があれば、そちらと組む", () => {
    const pairs = findPairs([deposit(21560)], [invoice(), invoice({ id: "d2", remaining: 21560 })], byName);
    expect(pairs).toEqual([{ moneyId: "m1", docId: "d2", kind: "settle", sure: true, fee: 0 }]);
  });
  it("手数料の差が違う請求書が2枚あれば、自動では決めない", () => {
    expect(findPairs([deposit(21560)], [invoice(), invoice({ id: "d2", remaining: 22500 })], byName)[0].sure).toBe(false);
  });
  it("同じ額の請求書が2枚なら、期限の近いほうと組む", () => {
    const pairs = findPairs([deposit(21560, { date: "2026-12-30" })], [invoice({ id: "nov", dueDate: "2026-11-30" }), invoice()], byName);
    expect(pairs[0]).toMatchObject({ docId: "d1", sure: true });
  });
  it("カナと漢字の違いは、手数料の差があってもAIに回す", () => {
    expect(unresolvedPairs([deposit(21560)], [invoice({ names: ["株式会社青葉工業"] })], byName)).toHaveLength(1);
  });
});

describe("unresolvedPairs", () => {
  it("金額と日付が合って、名前だけ分からないものをAIに回す", () => {
    expect(unresolvedPairs([money()], [doc({ names: ["株式会社青葉工業"] })], byName)).toHaveLength(1);
    expect(unresolvedPairs([money()], [doc()], byName)).toHaveLength(0);
  });
});
