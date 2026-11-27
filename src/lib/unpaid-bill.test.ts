import { describe, it, expect } from "vitest";
import { isUnpaidBill, unpaidBillRule } from "./unpaid-bill";

describe("isUnpaidBill", () => {
  it("支払期限のある請求書は、まだ払っていない", () => {
    expect(isUnpaidBill({ payment_due_date: "2026-04-30", document_type: "qualified_invoice" })).toBe(true);
    expect(isUnpaidBill({ payment_due_date: "2026-04-30", document_type: "category_invoice" })).toBe(true);
    expect(isUnpaidBill({ payment_due_date: "2026-04-30" })).toBe(true);
  });
  it("支払期限が無ければ、払い終わった扱いのまま（振込なら普通預金）", () => {
    expect(isUnpaidBill({ document_type: "qualified_invoice" })).toBe(false);
    expect(isUnpaidBill({ payment_due_date: null, document_type: "qualified_invoice" })).toBe(false);
    expect(isUnpaidBill({ payment_due_date: "4月末", document_type: "qualified_invoice" })).toBe(false);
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
