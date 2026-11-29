import { describe, it, expect } from "vitest";
import {
  defaultTaxCategory,
  taxCategoryOnAccountChange,
  taxCategoriesFor,
  taxCategoryAllowed,
  normalizeTaxCategory,
  normalizeTaxRate,
  taxFromGross,
  taxCategoryInfo,
  TAX_CATEGORY_LIST,
  alignTransitionTaxCategory,
} from "./tax-category";

describe("税率の持ち方を揃える", () => {
  it("小数でもパーセントでも同じ値になる", () => {
    expect(normalizeTaxRate(0.1)).toBe(0.1);
    expect(normalizeTaxRate(10)).toBe(0.1);
    expect(normalizeTaxRate(0.08)).toBe(0.08);
    expect(normalizeTaxRate(8)).toBe(0.08);
  });

  it("0 と 未設定 を区別する", () => {
    expect(normalizeTaxRate(0)).toBe(0);
    expect(normalizeTaxRate(null)).toBeNull();
    expect(normalizeTaxRate(undefined)).toBeNull();
  });

  it("読み取れない税率は判断しない", () => {
    expect(normalizeTaxRate(5)).toBeNull();
  });
});

describe("税区分の読み替え", () => {
  it("費用・収益以外の行には税区分を持たせない", () => {
    // 1,100円の買い物で 消耗品費／仮払消費税／現金 の3行すべてに
    // purchase_10 が付いていた。このまま足すと三重計上になる
    expect(normalizeTaxCategory("purchase_10", "assets", 0.1)).toBeNull();
    expect(normalizeTaxCategory("purchase_10", "liabilities", 0.1)).toBeNull();
    expect(normalizeTaxCategory("purchase_10", "equity", 0.1)).toBeNull();
    expect(normalizeTaxCategory("purchase_10", "expenses", 0.1)).toBe("purchase_10");
  });

  it("既に正しいコードはそのまま通す", () => {
    for (const c of TAX_CATEGORY_LIST) {
      const accountType = c.side === "sales" ? "revenue" : "expenses";
      expect(normalizeTaxCategory(c.code, accountType, c.rate)).toBe(c.code);
    }
  });

  it("意味を持たない表記は税区分なしにする", () => {
    for (const v of ["none", "なし", "no_tax", "not_applicable", "n/a", "不明"]) {
      expect(normalizeTaxCategory(v, "expenses", 0)).toBeNull();
    }
  });

  it("売上は税率から課税区分を決める（パーセント表記も拾う）", () => {
    expect(normalizeTaxCategory("taxable_sales", "revenue", 10)).toBe("sales_10");
    expect(normalizeTaxCategory("課税売上", "revenue", 0.08)).toBe("sales_08_reduced");
  });

  it("軽減税率の仕入れを 8% の区分に寄せる", () => {
    expect(normalizeTaxCategory("purchase_8", "expenses", 0.08)).toBe("purchase_08_reduced");
  });

  it("経過措置は割合を読み取って対応する区分にする", () => {
    expect(normalizeTaxCategory("purchase_10_80", "expenses", 0.1)).toBe("purchase_10_trans_80");
    expect(normalizeTaxCategory("purchase_80_percent_deductible", "expenses", 0.1)).toBe(
      "purchase_10_trans_80"
    );
    expect(normalizeTaxCategory("経過措置70", "expenses", 0.08)).toBe("purchase_08_trans_70");
  });

  it("非課税・不課税の仕入れを区別する", () => {
    expect(normalizeTaxCategory("non_taxable_purchase", "expenses", 0)).toBe("purchase_out_of_scope");
    expect(normalizeTaxCategory("purchase_non_taxable", "expenses", 0)).toBe("purchase_out_of_scope");
    expect(normalizeTaxCategory("exempt", "expenses", 0)).toBe("purchase_exempt");
  });

  it("判断できないものは課税取引に寄せない（納税額が変わるため）", () => {
    expect(normalizeTaxCategory("よく分からない何か", "expenses", null)).toBeNull();
    expect(normalizeTaxCategory("", "expenses", 0.1)).toBeNull();
    expect(normalizeTaxCategory(null, "expenses", 0.1)).toBeNull();
  });

  it("読み替えた結果は必ずマスタに存在する", () => {
    const samples: [string, "expenses" | "revenue", number][] = [
      ["purchase_10", "expenses", 0.1],
      ["purchase_10_80", "expenses", 0.1],
      ["purchase_8", "expenses", 0.08],
      ["taxable_sales", "revenue", 10],
      ["non_taxable_purchase", "expenses", 0],
      ["purchase_80_percent_deductible", "expenses", 0.1],
    ];
    for (const [raw, type, rate] of samples) {
      const code = normalizeTaxCategory(raw, type, rate);
      expect(code, `${raw} が読み替えられない`).not.toBeNull();
      expect(taxCategoryInfo(code), `${code} がマスタに無い`).not.toBeNull();
    }
  });
});

describe("税込金額からの消費税額", () => {
  it("1円未満は切り捨てる", () => {
    expect(taxFromGross(1100, 0.1)).toBe(100);
    expect(taxFromGross(1080, 0.08)).toBe(80);
    expect(taxFromGross(999, 0.1)).toBe(90); // 90.8... → 90
  });

  it("0円は0円", () => {
    expect(taxFromGross(0, 0.1)).toBe(0);
  });
});


describe("手入力の初期の税区分", () => {
  it("費用は標準税率、給料・租税公課は不課税、支払利息・保険料は非課税", () => {
    expect(defaultTaxCategory("expenses", "消耗品費")).toBe("purchase_10");
    expect(defaultTaxCategory("expenses", "水道光熱費")).toBe("purchase_10");
    expect(defaultTaxCategory("expenses", "給料手当")).toBe("purchase_out_of_scope");
    expect(defaultTaxCategory("expenses", "租税公課")).toBe("purchase_out_of_scope");
    expect(defaultTaxCategory("expenses", "支払利息")).toBe("purchase_exempt");
    expect(defaultTaxCategory("expenses", "損害保険料")).toBe("purchase_exempt");
  });
  it("収益は標準税率、受取利息は非課税、受取配当金は不課税", () => {
    expect(defaultTaxCategory("revenue", "売上高")).toBe("sales_10");
    expect(defaultTaxCategory("revenue", "受取利息")).toBe("sales_exempt");
    expect(defaultTaxCategory("revenue", "受取配当金")).toBe("sales_out_of_scope");
  });
  it("資産・負債の行には税区分を付けない", () => {
    expect(defaultTaxCategory("assets", "普通預金")).toBeNull();
    expect(defaultTaxCategory("liabilities", "買掛金")).toBeNull();
    expect(taxCategoriesFor("assets")).toEqual([]);
    expect(taxCategoriesFor("revenue").every((c) => c.side === "sales")).toBe(true);
  });
});

describe("輸入の消費税の区分", () => {
  it("仮払消費税（資産）の行には輸入の区分だけを付けられる。ほかの資産の行には付けない", () => {
    expect(taxCategoriesFor("assets", "仮払消費税").map((c) => c.code)).toEqual(["purchase_import_10", "purchase_import_08", "purchase_import_local"]);
    expect(taxCategoriesFor("assets", "普通預金")).toEqual([]);
    expect(taxCategoryAllowed("assets", "仮払消費税", "purchase_import_10")).toBe(true);
    expect(taxCategoryAllowed("assets", "仮払消費税", "purchase_10")).toBe(false);
    expect(taxCategoryAllowed("expenses", "租税公課", "purchase_import_10")).toBe(true); // 税込経理
    expect(taxCategoryAllowed("revenue", "売上高", "purchase_10")).toBe(false);
  });
});

describe("科目を変えたときの税区分", () => {
  it("8%軽減のまま会議費に直しても、8%軽減を残す", () => {
    expect(taxCategoryOnAccountChange("purchase_08_reduced", "expenses", "会議費")).toBe("purchase_08_reduced");
    expect(taxCategoryOnAccountChange("purchase_10_trans_80", "expenses", "消耗品費")).toBe("purchase_10_trans_80");
    expect(taxCategoryOnAccountChange("sales_08_reduced", "revenue", "売上高")).toBe("sales_08_reduced");
  });
  it("空・非課税・反対側・貸倒れ・輸入の区分は、新しい科目の初期値にする", () => {
    expect(taxCategoryOnAccountChange("", "expenses", "会議費")).toBe("purchase_10");
    expect(taxCategoryOnAccountChange(null, "expenses", "会議費")).toBe("purchase_10");
    expect(taxCategoryOnAccountChange("purchase_exempt", "expenses", "会議費")).toBe("purchase_10");
    expect(taxCategoryOnAccountChange("purchase_08_reduced", "revenue", "売上高")).toBe("sales_10");
    expect(taxCategoryOnAccountChange("bad_debt_08", "expenses", "消耗品費")).toBe("purchase_10");
    expect(taxCategoryOnAccountChange("purchase_import_08", "expenses", "消耗品費")).toBe("purchase_10");
  });
  it("新しい科目が非課税・不課税・資産なら、その初期値にする", () => {
    expect(taxCategoryOnAccountChange("purchase_08_reduced", "expenses", "給料手当")).toBe(defaultTaxCategory("expenses", "給料手当"));
    expect(taxCategoryOnAccountChange("purchase_08_reduced", "expenses", "租税公課")).toBe("purchase_out_of_scope");
    expect(taxCategoryOnAccountChange("purchase_08_reduced", "assets", "現金")).toBeNull();
  });
});

describe("固定資産の科目の税区分", () => {
  it("建物・車両・器具備品・ソフトウェアの行では、仕入の税区分（輸入・貸倒れを除く）を選べる", () => {
    const codes = taxCategoriesFor("assets", "車両運搬具").map((c) => c.code);
    expect(codes).toContain("purchase_10");
    expect(codes).toContain("purchase_08_reduced");
    expect(codes.some((c) => c.startsWith("sales"))).toBe(false);
    expect(taxCategoriesFor("assets", "ソフトウェア").length).toBeGreaterThan(0);
    expect(taxCategoriesFor("assets", "普通預金")).toEqual([]);
    expect(taxCategoriesFor("assets", "土地")).toEqual([]);
  });
  it("最初の税区分は、買った（借方の）行だけ課税仕入10%。減価償却・売却で減らす貸方の行には付けない", () => {
    expect(defaultTaxCategory("assets", "器具備品", "debit")).toBe("purchase_10");
    expect(defaultTaxCategory("assets", "器具備品", "credit")).toBeNull();
    expect(defaultTaxCategory("assets", "器具備品")).toBeNull();
    expect(taxCategoryOnAccountChange(null, "assets", "車両運搬具", "debit")).toBe("purchase_10");
    expect(defaultTaxCategory("expenses", "消耗品費", "credit")).toBe("purchase_10");
  });
});

describe("経過措置の割合を取引の日に合わせる", () => {
  it("2026-09-30 までは 80%、2026-10-01 からは 70%", () => {
    expect(alignTransitionTaxCategory("purchase_10_trans_80", "2026-09-30")).toBe("purchase_10_trans_80");
    expect(alignTransitionTaxCategory("purchase_10_trans_80", "2026-10-01")).toBe("purchase_10_trans_70");
    expect(alignTransitionTaxCategory("purchase_08_trans_80", "2026-11-29")).toBe("purchase_08_trans_70");
  });
  it("AIが新しい割合を古い日付に付けていても、日付の割合に戻す", () => {
    expect(alignTransitionTaxCategory("purchase_10_trans_70", "2026-08-15")).toBe("purchase_10_trans_80");
    expect(alignTransitionTaxCategory("purchase_10_trans_80", "2028-10-01")).toBe("purchase_10_trans_50");
    expect(alignTransitionTaxCategory("purchase_08_trans_50", "2030-10-01")).toBe("purchase_08_trans_30");
  });
  it("経過措置でない区分・空は変えない", () => {
    expect(alignTransitionTaxCategory("purchase_10", "2026-11-29")).toBe("purchase_10");
    expect(alignTransitionTaxCategory("sales_10", "2026-11-29")).toBe("sales_10");
    expect(alignTransitionTaxCategory(null, "2026-11-29")).toBeNull();
    expect(alignTransitionTaxCategory(undefined, "2026-11-29")).toBeUndefined();
  });
  it("日付が分からないとき・経過措置の期間を過ぎた日は変えない", () => {
    expect(alignTransitionTaxCategory("purchase_10_trans_80", null)).toBe("purchase_10_trans_80");
    expect(alignTransitionTaxCategory("purchase_10_trans_80", "R8.11.29")).toBe("purchase_10_trans_80");
    expect(alignTransitionTaxCategory("purchase_10_trans_30", "2031-10-01")).toBe("purchase_10_trans_30");
  });
});
