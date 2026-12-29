import { describe, expect, it } from "vitest";
import { matchWaiting, moneyChange, paymentFromStatement, isOrganizationName, paymentFromText, planPaymentChange, printedPaymentMethod, relabelDescription, waitsForStatement, type StatementMoney, type WaitingDoc } from "./payment-method";

describe("printedPaymentMethod", () => {
  it("書類に書いてある文字があるときだけ使う", () => {
    expect(printedPaymentMethod("cash", "お預り 2,000 お釣り 500")).toBe("cash");
    expect(printedPaymentMethod("card", "Visa - 1234")).toBe("card");
    expect(printedPaymentMethod("card", "**** 5678")).toBe("card");
    expect(printedPaymentMethod("e_money", "交通系IC支払")).toBe("e_money");
    expect(printedPaymentMethod("e_money", "PayPay")).toBe("e_money");
    expect(printedPaymentMethod("bank_transfer", "お振込先 〇〇銀行")).toBe("bank_transfer");
  });
  it("根拠が無い・合わないものは、分からないにする", () => {
    expect(printedPaymentMethod("cash", null)).toBeNull();
    expect(printedPaymentMethod("cash", "")).toBeNull();
    expect(printedPaymentMethod("cash", "Amount paid $20.00")).toBeNull();
    expect(printedPaymentMethod("cash", "領収いたしました")).toBeNull();
    expect(printedPaymentMethod("cash", "キャッシュレス")).toBeNull();
    expect(printedPaymentMethod("card", "お預り 1,000")).toBeNull();
    expect(printedPaymentMethod("personal", "現金")).toBeNull();
  });
});

describe("paymentFromText", () => {
  it("1つに決まるときだけ", () => {
    expect(paymentFromText("10月3日 セブン 1,280円 現金")).toBe("cash");
    expect(paymentFromText("会社のカードで払いました")).toBe("card");
    expect(paymentFromText("現金ではないです")).toBeNull();
    expect(paymentFromText("現金かカード")).toBeNull();
    expect(paymentFromText("文房具です")).toBeNull();
    expect(paymentFromText(null)).toBeNull();
  });
});

describe("waitsForStatement", () => {
  it("支払方法の分からない領収書・請求書は待つ", () => {
    expect(waitsForStatement({ direction: "received", document_type: "receipt" })).toBe(true);
    expect(waitsForStatement({ direction: "received", document_type: "category_invoice" })).toBe(true);
  });
  it("分かっている・これから払う請求書・自社が出した書類・売上日報は待たない", () => {
    expect(waitsForStatement({ direction: "received", document_type: "receipt", payment_method: "card" })).toBe(false);
    expect(waitsForStatement({ direction: "received", document_type: "category_invoice", payment_due_date: "2026-12-31" })).toBe(false);
    expect(waitsForStatement({ direction: "issued", document_type: "receipt" })).toBe(false);
    expect(waitsForStatement({ direction: "received", sales_report: true })).toBe(false);
  });
});

describe("moneyChange", () => {
  const base = { from: "cash", documentType: "receipt" } as const;
  it("現金の仕訳は、支払方法に合う科目に直す", () => {
    expect(moneyChange({ ...base, account: "現金", to: "card" }).to).toBe("未払金");
    expect(moneyChange({ ...base, account: "現金", to: "bank_transfer" }).to).toBe("普通預金");
  });
  it("社長の立替は、会社が払ったと言われない限り変えない", () => {
    expect(moneyChange({ ...base, account: "役員借入金", to: "card" })).toEqual({ to: null, reason: "advance" });
    expect(moneyChange({ ...base, account: "役員借入金", to: "bank_transfer", companyPaid: true }).to).toBe("普通預金");
  });
  it("請求書の未払金は、払った記録が来るまで変えない。領収書は変える", () => {
    expect(moneyChange({ account: "未払金", from: null, to: "bank_transfer", documentType: "category_invoice" }).to).toBeNull();
    expect(moneyChange({ account: "未払金", from: "card", to: "bank_transfer", documentType: "receipt" }).to).toBe("普通預金");
  });
  it("自社が出した書類は、現金になっていた分だけ直す", () => {
    expect(moneyChange({ account: "現金", from: "cash", to: "bank_transfer", documentType: "receipt", issued: true }).to).toBe("普通預金");
    expect(moneyChange({ account: "売掛金", from: "cash", to: "bank_transfer", documentType: "category_invoice", issued: true }).to).toBeNull();
  });
  it("デビットカードの預金はそのまま。振込からカードへの変更は直す", () => {
    expect(moneyChange({ account: "普通預金", from: null, to: "card", documentType: "receipt" }).to).toBeNull();
    expect(moneyChange({ account: "普通預金", from: "bank_transfer", to: "card", documentType: "receipt" }).to).toBe("未払金");
    expect(moneyChange({ account: "普通預金", from: "card", to: "cash", documentType: "receipt" }).to).toBe("現金");
  });
});

describe("relabelDescription", () => {
  it("末尾の支払方法だけを直す", () => {
    expect(relabelDescription("Canva 月額（現金）", "card")).toBe("Canva 月額（カード）");
    expect(relabelDescription("Canva 月額", "card")).toBe("Canva 月額");
    expect(relabelDescription(null, "card")).toBeNull();
  });
});

describe("matchWaiting", () => {
  const doc = (p: Partial<WaitingDoc> = {}): WaitingDoc => ({ id: "r1", date: "2026-10-08", amount: 1180, direction: "out", names: ["Canva Pty Ltd"], documentType: "receipt", foreign: false, ...p });
  const money = (p: Partial<StatementMoney> = {}): StatementMoney => ({ id: "m1", source: "card", date: "2026-10-09", amount: 1180, direction: "out", text: "CANVA PTY LTD", ...p });
  it("金額・日付・相手が合えば組む", () => {
    expect(matchWaiting([doc()], [money()])).toHaveLength(1);
  });
  it("相手が分からない・金額が違う・日付が離れているものは組まない", () => {
    expect(matchWaiting([doc()], [money({ text: "AMAZON" })])).toHaveLength(0);
    expect(matchWaiting([doc()], [money({ amount: 1200 })])).toHaveLength(0);
    expect(matchWaiting([doc()], [money({ date: "2026-11-08" })])).toHaveLength(0);
    expect(matchWaiting([doc()], [money({ direction: "in" })])).toHaveLength(0);
  });
  it("外貨の書類は、換算の差を認める", () => {
    expect(matchWaiting([doc({ amount: 3200, foreign: true })], [money({ amount: 3307 })])).toHaveLength(1);
    expect(matchWaiting([doc({ amount: 3200, foreign: true })], [money({ amount: 3900 })])).toHaveLength(0);
  });
  it("同じ額が2件でも、明細1行に書類は1つ", () => {
    const r = matchWaiting([doc(), doc({ id: "r2", date: "2026-10-01" })], [money()]);
    expect(r.map((x) => x.doc.id)).toEqual(["r1"]);
  });
  it("請求書は、あとからの振込とも組む", () => {
    expect(matchWaiting([doc({ documentType: "category_invoice" })], [money({ source: "bank", date: "2026-11-30" })])).toHaveLength(1);
  });
});

describe("paymentFromStatement", () => {
  it("通帳のデビットはカード", () => {
    expect(paymentFromStatement({ source: "bank", text: "Visaデビット 1234 CANVA" })).toBe("card");
    expect(paymentFromStatement({ source: "bank", text: "振込 フルヤ" })).toBe("bank_transfer");
    expect(paymentFromStatement({ source: "card", text: "CANVA" })).toBe("card");
  });
});

describe("isOrganizationName", () => {
  it("会社・店の名前と、人の名前を分ける", () => {
    for (const n of ["株式会社かみや紙業", "㈱みどり", "(株)みどり", "Railway Corporation", "Vercel Inc.", "青空商店", "山田税理士事務所", "うな和名駅店"]) expect(isOrganizationName(n)).toBe(true);
    for (const n of ["山田太郎", "佐藤花子", "タカハシ ジロウ", "John Smith", "店村太郎"]) expect(isOrganizationName(n)).toBe(false);
  });
});

describe("planPaymentChange", () => {
  const J = (account: string, over = {}) => ({ id: "j1", description: null, locked: false, settled: false, lines: [{ accountName: "通信費", debit: 1000, credit: 0 }, { accountName: "仮払消費税", debit: 100, credit: 0 }, { accountName: account, debit: 0, credit: 1100 }], ...over });
  const base = { from: "cash", to: "card" as const, issued: false, documentType: "receipt", waiting: false };
  it("現金の仕訳は、科目も直す", () => {
    expect(planPaymentChange({ ...base, journals: [J("現金")] })).toMatchObject({ kind: "journal", edits: [{ entryId: "j1", lineIndex: 2, from: "現金", to: "未払金" }] });
  });
  it("社長の立替は、表示だけ直す", () => {
    expect(planPaymentChange({ ...base, journals: [J("役員借入金")] })).toMatchObject({ kind: "label", edits: [] });
    expect(planPaymentChange({ ...base, journals: [J("役員借入金")], companyPaid: true }).kind).toBe("journal");
  });
  it("待っている書類は仕訳を作る。仕訳の無い書類は表示だけ", () => {
    expect(planPaymentChange({ ...base, from: null, waiting: true, journals: [] }).kind).toBe("make");
    expect(planPaymentChange({ ...base, journals: [] }).kind).toBe("label");
  });
  it("締めた年度・明細とつながった仕訳は直さない。締めた年度でも、表示だけなら直せる", () => {
    expect(planPaymentChange({ ...base, journals: [J("現金", { locked: true })] }).kind).toBe("blocked");
    expect(planPaymentChange({ ...base, journals: [J("現金", { settled: true })] }).kind).toBe("blocked");
    expect(planPaymentChange({ ...base, journals: [J("役員借入金", { locked: true })] }).kind).toBe("label");
    expect(planPaymentChange({ ...base, to: "bank_transfer", journals: [J("普通預金", { settled: true })] }).kind).toBe("label");
  });
  it("もう同じ支払方法で、仕訳も合っていれば何もしない", () => {
    expect(planPaymentChange({ ...base, from: "card", journals: [J("未払金")] }).kind).toBe("none");
  });
  it("お金の行が2つあれば、仕訳は触らない", () => {
    const j = J("現金");
    j.lines.push({ accountName: "未払金", debit: 0, credit: 500 });
    expect(planPaymentChange({ ...base, journals: [j] })).toMatchObject({ kind: "label", edits: [] });
  });
});
