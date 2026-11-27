import { describe, it, expect } from "vitest";
import { journalHref, backTarget } from "./journal-link";

const C = "c1";

describe("journalHref", () => {
  it("仕訳帳のURLに戻り先を付ける", () => {
    const href = journalHref(C, "e1", "2026/03/05", "/clients/c1/documents?tab=received");
    const u = new URL(href, "http://x");
    expect(u.pathname).toBe("/clients/c1/ledgers");
    expect(u.searchParams.get("entry")).toBe("e1");
    expect(u.searchParams.get("date")).toBe("2026-03-05");
    expect(u.searchParams.get("back")).toBe("/clients/c1/documents?tab=received");
  });
});

describe("backTarget", () => {
  it("画面ごとにボタンの文字を変える", () => {
    expect(backTarget("/clients/c1/documents?tab=received", C)).toEqual({ href: "/clients/c1/documents?tab=received", label: "証憑に戻る" });
    expect(backTarget("/clients/c1/invoices", C)?.label).toBe("請求書に戻る");
    expect(backTarget("/clients/c1/assets", C)?.label).toBe("固定資産に戻る");
    expect(backTarget("/clients/c1/closing", C)?.label).toBe("元の画面に戻る");
  });
  it("よそのサイト・別の顧問先・仕訳帳自身には戻らない", () => {
    expect(backTarget("https://evil.example/clients/c1/documents", C)).toBe(null);
    expect(backTarget("//evil.example/clients/c1/", C)).toBe(null);
    expect(backTarget("/clients/c2/documents", C)).toBe(null);
    expect(backTarget("/clients/c1/ledgers?tab=journal", C)).toBe(null);
    expect(backTarget(null, C)).toBe(null);
  });
});
