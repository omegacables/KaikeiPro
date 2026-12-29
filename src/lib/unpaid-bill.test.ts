import { describe, it, expect } from "vitest";
import { isUnpaidBill, unpaidBillRule } from "./unpaid-bill";

describe("isUnpaidBill", () => {
  it("支払期限のある請求書は、まだ払っていない", () => {
    expect(isUnpaidBill({ payment_due_date: "2026-04-30", document_type: "qualified_invoice" })).toBe(true);
    expect(isUnpaidBill({ payment_due_date: "2026-04-30", document_type: "category_invoice" })).toBe(true);
    expect(isUnpaidBill({ payment_due_date: "2026-04-30" })).toBe(true);
  });
  it("支払期限も振込先も無ければ、未払いとは決めつけない", () => {
    expect(isUnpaidBill({ document_type: "qualified_invoice" })).toBe(false);
    expect(isUnpaidBill({ payment_due_date: null, document_type: "qualified_invoice" })).toBe(false);
    expect(isUnpaidBill({ payment_due_date: "4月末", document_type: "qualified_invoice" })).toBe(false);
  });
  it("支払期限が無くても、振込先が書かれた請求書はまだ払っていない", () => {
    expect(isUnpaidBill({ payment_method: "bank_transfer", document_type: "category_invoice" })).toBe(true);
    expect(isUnpaidBill({ payment_method: "card", document_type: "category_invoice" })).toBe(false);
    expect(isUnpaidBill({ payment_method: "bank_transfer", document_type: "receipt" })).toBe(false);
    // 振込明細などは、振り込んだ記録
    expect(isUnpaidBill({ payment_method: "bank_transfer", document_type: "other" })).toBe(false);
  });
  it("領収書・レシートは払い終わった証拠なので、未払いにしない", () => {
    expect(isUnpaidBill({ payment_due_date: "2026-04-30", document_type: "receipt" })).toBe(false);
  });
});

describe("unpaidBillRule", () => {
  it("買掛金と未払金の使い分けと、支払期限を書く", () => {
    const r = unpaidBillRule("2026-04-30");
    expect(r).toContain("2026-04-30");
    expect(r).toContain("買掛金");
    expect(r).toContain("未払金");
  });
});
