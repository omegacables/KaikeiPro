import { describe, it, expect } from "vitest";
import { journalSourceLabel, journalOriginOf } from "./journal-source";

describe("journalSourceLabel", () => {
  it("作った画面（metadata.origin）があればそれを出す", () => {
    expect(journalSourceLabel("manual", { origin: "invoice" })).toBe("請求書");
    expect(journalSourceLabel("manual", { origin: "payroll", partner_name: "x" })).toBe("給与");
  });
  it("無ければ source の名前（借入金台帳の仕訳は「借入金」）", () => {
    expect(journalSourceLabel("loan", null)).toBe("借入金");
    expect(journalSourceLabel("manual", {})).toBe("手入力");
    expect(journalSourceLabel(null)).toBe("手入力");
  });
  it("知らない origin は無視する", () => {
    expect(journalOriginOf({ origin: "zzz" })).toBe(null);
  });
});
