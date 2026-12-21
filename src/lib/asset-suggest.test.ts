import { describe, expect, it } from "vitest";
import { accountForKind, assetCandidates, methodOptions, smallAssetLimit, type CandidateEntry } from "./asset-suggest";

const entry = (p: Partial<CandidateEntry> & { name?: string; type?: string; debit?: number } = {}): CandidateEntry => ({
  id: p.id ?? "e1",
  date: p.date ?? "2026-10-24",
  source: p.source ?? "ai",
  origin: p.origin ?? null,
  lines: p.lines ?? [{ id: `${p.id ?? "e1"}-l`, accountName: p.name ?? "消耗品費", accountType: p.type ?? "expenses", debit: p.debit ?? 149_800 }],
});

describe("assetCandidates", () => {
  it("10万円以上の消耗品費と、台帳に無い固定資産の科目を拾う", () => {
    expect(assetCandidates([entry()], [])).toHaveLength(1);
    expect(assetCandidates([entry({ debit: 99_999 })], [])).toHaveLength(0);
    expect(assetCandidates([entry({ name: "車両運搬具", type: "assets", debit: 2_400_000 })], [])[0].booked).toBe(true);
  });
  it("外注費・リース・期首残高・減価償却の仕訳は拾わない", () => {
    expect(assetCandidates([entry({ name: "外注費" }), entry({ name: "車両リース料" }), entry({ source: "closing", name: "器具備品", type: "assets" }), entry({ origin: "asset", name: "器具備品", type: "assets" })], [])).toHaveLength(0);
  });
  it("同じ額・近い日の資産が台帳にあれば出さない。1つの資産は1回だけ当てる", () => {
    const two = [entry({ id: "a" }), entry({ id: "b", date: "2026-10-25" })];
    expect(assetCandidates(two, [{ date: "2026-10-24", cost: 149_800 }]).map((c) => c.entry.id)).toEqual(["b"]);
    expect(assetCandidates([entry()], [{ date: "2025-10-24", cost: 149_800 }])).toHaveLength(1);
  });
});

describe("methodOptions", () => {
  const base = { cost: 149_800, date: "2026-10-24", accountName: "器具備品", entityType: "corporation" as const, smallRoom: 3_000_000 };
  const methods = (p: Partial<Parameters<typeof methodOptions>[0]>) => methodOptions({ ...base, ...p }).map((o) => o.method);
  it("少額の特例は、2026年4月から40万円未満（その前は30万円未満）", () => {
    expect(smallAssetLimit("2026-03-31")).toBe(300_000);
    expect(smallAssetLimit("2026-04-01")).toBe(400_000);
    expect(methods({ cost: 350_000 })[0]).toBe("small_immediate");
    expect(methods({ cost: 350_000, date: "2026-03-31" })[0]).toBe("declining_balance");
    expect(methods({ cost: 400_000 })).not.toContain("small_immediate");
  });
  it("20万円未満は3年均等も選べる。年300万円の枠を使い切ったら、特例は出さない", () => {
    expect(methods({})).toEqual(["small_immediate", "lump_sum", "declining_balance", "straight_line"]);
    expect(methods({ smallRoom: 100_000 })[0]).toBe("lump_sum");
    expect(methods({ cost: 200_000 })).not.toContain("lump_sum");
  });
  it("法人は定率法、個人は定額法が先。ソフトウェアは定額法だけ", () => {
    expect(methods({ cost: 1_000_000 })).toEqual(["declining_balance", "straight_line"]);
    expect(methods({ cost: 1_000_000, entityType: "individual" })).toEqual(["straight_line", "declining_balance"]);
    expect(methods({ cost: 1_000_000, accountName: "ソフトウェア" })).toEqual(["straight_line"]);
  });
});

describe("accountForKind", () => {
  it("会社にある科目から選び、無ければ近い科目にする", () => {
    expect(accountForKind("pc", [{ name: "建物" }, { name: "工具器具備品" }])?.name).toBe("工具器具備品");
    expect(accountForKind("software", [{ name: "器具備品" }, { name: "ソフトウェア" }])?.name).toBe("ソフトウェア");
    expect(accountForKind("car", [])).toBeNull();
  });
});
