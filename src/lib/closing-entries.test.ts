import { describe, it, expect } from "vitest";
import { isClosingEntry, closingKindOf } from "./closing-entries";

describe("isClosingEntry", () => {
  it("決算処理の画面で作った仕訳と、決算の画面（減価償却・貸倒引当金・消費税等・法人税等）で作った仕訳", () => {
    expect(isClosingEntry("closing", "期首商品棚卸高の振替")).toBe(true);
    expect(isClosingEntry("manual", "減価償却費（2025-04-01〜2026-03-31）")).toBe(true);
    expect(isClosingEntry("manual", "貸倒引当金の繰入")).toBe(true);
    expect(isClosingEntry("manual", "消費税等の計上（2025-04-01〜2026-03-31）")).toBe(true);
    expect(isClosingEntry("manual", "法人税等の計上（2025-04-01〜2026-03-31）")).toBe(true);
  });
  it("決算日付けでも、ふだんの取引は含めない", () => {
    expect(isClosingEntry("bank", "振込手数料")).toBe(false);
    expect(isClosingEntry("bank", "社会保険料 納付（2月分）")).toBe(false);
    expect(isClosingEntry("manual", "売上計上: 株式会社みほん百貨 INV-2026-0301")).toBe(false);
    expect(isClosingEntry("loan", "返済 テスト銀行")).toBe(false);
  });
});

describe("closingKindOf", () => {
  it("摘要から種別を決める", () => {
    expect(closingKindOf("消費税等の計上（…）")).toBe("消費税");
    expect(closingKindOf("法人税等の計上（…）")).toBe("法人税等");
    expect(closingKindOf("減価償却費（…）")).toBe("減価償却");
    expect(closingKindOf("期末商品棚卸高の計上")).toBe("棚卸");
    expect(closingKindOf("貸倒引当金の戻入")).toBe("引当金");
    expect(closingKindOf("未払費用　社会保険料(３月分会社負担）")).toBe("未払費用");
    expect(closingKindOf("何か")).toBe("その他");
  });
  it("仕訳追加で選んだ種別が残っていれば、摘要より優先する", () => {
    expect(closingKindOf("期末の商品の計上", "棚卸")).toBe("棚卸");
    expect(closingKindOf("貸倒引当金の繰入", "その他")).toBe("その他");
  });
  it("残した種別が無い（以前の仕訳）・空なら、摘要から決める", () => {
    expect(closingKindOf("期末商品棚卸高の計上", null)).toBe("棚卸");
    expect(closingKindOf("期末商品棚卸高の計上", "  ")).toBe("棚卸");
    expect(closingKindOf("何か", undefined)).toBe("その他");
  });
});
