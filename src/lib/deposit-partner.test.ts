import { describe, it, expect } from "vitest";
import { partnerByOpenAmount, partnerFromAiIndex } from "./deposit-partner";

describe("partnerByOpenAmount", () => {
  const open = [
    { partnerId: "sample", remaining: 1_848_000 },
    { partnerId: "mihon", remaining: 2_200_000 },
  ];
  it("残りがぴったり同じ請求書が1社分だけなら、その取引先（5-9: サンプル商店 1,848,000）", () => {
    expect(partnerByOpenAmount(1_848_000, open)).toBe("sample");
  });
  it("当てはまらない・2社以上に当てはまるときは決めない", () => {
    expect(partnerByOpenAmount(1_000, open)).toBeNull();
    expect(partnerByOpenAmount(2_200_000, [...open, { partnerId: "other", remaining: 2_200_000 }])).toBeNull();
  });
  it("同じ取引先の請求書が2枚同じ額でも、取引先は1社なので決める", () => {
    expect(partnerByOpenAmount(5_000, [{ partnerId: "a", remaining: 5_000 }, { partnerId: "a", remaining: 5_000 }])).toBe("a");
  });
});

describe("partnerFromAiIndex", () => {
  const partners = [{ id: "x" }, { id: "y" }];
  it("P番号・数字を取引先IDに直す", () => {
    expect(partnerFromAiIndex("P1", partners)).toBe("y");
    expect(partnerFromAiIndex(0, partners)).toBe("x");
  });
  it("範囲外・null・でたらめは null", () => {
    expect(partnerFromAiIndex("P2", partners)).toBeNull();
    expect(partnerFromAiIndex(null, partners)).toBeNull();
    expect(partnerFromAiIndex("株式会社ABC", partners)).toBeNull();
  });
});
