import { describe, it, expect } from "vitest";
import {
  pickReferences,
  dateRangeInRows,
  findSameMoneyEntry,
  amountsInRow,
  formatPastEntry,
  readAiLines,
  checkStatementVoucher,
  type PastEntry,
  fixConsumptionTax, fixTaxCategory, splitConsumptionTax,
} from "./bank-reference";

const line = (accountCode: string, accountName: string, debit: number, credit: number, extra: Partial<PastEntry["lines"][number]> = {}) => ({
  accountCode,
  accountName,
  debit,
  credit,
  taxCategory: null,
  subAccount: null,
  ...extra,
});

// 株式会社テストの2月の仕訳（5-13 の手本になるもの）
const past: PastEntry[] = [
  {
    date: "2026-02-10",
    description: "源泉所得税・住民税 納付（1月分）",
    lines: [line("2400", "預り金", 55_000, 0), line("2410", "預り金（源泉所得税）", 3_063, 0), line("1120", "普通預金", 0, 58_063)],
  },
  {
    date: "2026-02-20",
    description: "株式会社ダミー工芸 2月分 仕入",
    lines: [line("5100", "仕入高", 900_000, 0, { taxCategory: "purchase_10" }), line("1700", "仮払消費税", 90_000, 0), line("2100", "買掛金", 0, 990_000, { subAccount: "株式会社ダミー工芸" })],
  },
  {
    date: "2026-02-28",
    description: "社会保険料 納付（1月分）",
    lines: [line("2400", "預り金", 135_000, 0), line("5250", "法定福利費", 140_000, 0), line("1120", "普通預金", 0, 275_000)],
  },
  {
    date: "2026-02-28",
    description: "有限会社ためし雑貨 入金",
    lines: [line("1120", "普通預金", 1_144_000, 0), line("1150", "売掛金", 0, 1_144_000, { subAccount: "有限会社ためし雑貨" })],
  },
];

describe("pickReferences", () => {
  it("合計が明細の金額と同じ仕訳を選ぶ（国税 58,063 → 前月の預り金の納付）", () => {
    const refs = pickReferences({ text: "2026/03/10,国税・地方税 納付,58063,,16303780", amounts: [58_063, 16_303_780] }, past);
    expect(refs[0].description).toBe("源泉所得税・住民税 納付（1月分）");
  });
  it("金額が違っても、相手の名前が補助科目・摘要と同じなら選ぶ", () => {
    const refs = pickReferences({ text: "振込 有限会社ためし雑貨", amounts: [1_232_000] }, past);
    expect(refs.map((r) => r.description)).toEqual(["有限会社ためし雑貨 入金"]);
  });
  it("行の金額だけが同じ仕訳は弱い手がかり。合計が同じ仕訳を先にする", () => {
    const extra: PastEntry = { date: "2026-02-27", description: "別の仕訳", lines: [line("5100", "仕入高", 990_000, 0), line("1120", "普通預金", 0, 990_000)] };
    const refs = pickReferences({ text: "振込 カ）ダミーコウゲイ", amounts: [990_000] }, [...past, extra]);
    expect(refs[0].description).toBe("別の仕訳");
    expect(refs.map((r) => r.description)).toContain("株式会社ダミー工芸 2月分 仕入");
  });
  it("何も当たらなければ選ばない・最大の本数で切る", () => {
    expect(pickReferences({ text: "ATM引出", amounts: [50_000] }, past)).toEqual([]);
    expect(pickReferences({ text: "x", amounts: [58_063, 275_000, 1_144_000] }, past, 2)).toHaveLength(2);
  });
});

describe("dateRangeInRows / amountsInRow", () => {
  it("最初と最後の日付を拾う（いろいろな書き方）", () => {
    expect(dateRangeInRows([["2026/03/10", "x"], ["2026/3/2", "y"], ["2026年3月31日"]])).toEqual({ from: "2026-03-02", to: "2026-03-31" });
    expect(dateRangeInRows([["口座", "1234"]])).toBeNull();
  });
  it("金額だけを拾う（日付・空欄は拾わない）", () => {
    expect(amountsInRow(["2026/03/10", "国税", "58,063", "", "16303780"])).toEqual([58_063, 16_303_780]);
    expect(amountsInRow(["20260310", "¥1,200"])).toEqual([1_200]);
  });
  it("出金がマイナス付きの明細（楽天銀行のCSV）でも、金額を拾って先月の同じ支払いを見つける", () => {
    expect(amountsInRow(["20261130", "-11000", "5,000,000", "▲1,200", "−300"])).toEqual([11_000, 5_000_000, 1_200, 300]);
  });
  it("区切りのない日付（楽天銀行のCSV）も読む。残高や口座番号は日付とみなさない", () => {
    expect(dateRangeInRows([["20260924", "788458", "1234567"], ["20261030", "-229", "20269999"]])).toEqual({ from: "2026-09-24", to: "2026-10-30" });
  });
});

describe("formatPastEntry", () => {
  it("補助科目と税区分を添えて1行にする", () => {
    expect(formatPastEntry(past[1])).toBe(
      "2026-02-20 「株式会社ダミー工芸 2月分 仕入」 借方: 5100 仕入高 900000 [purchase_10] ／ 1700 仮払消費税 90000 ｜ 貸方: 2100 買掛金（補助:株式会社ダミー工芸） 990000"
    );
  });
});

describe("readAiLines", () => {
  it("科目・金額・税区分・補助科目を読み、読めない行は捨てる", () => {
    const lines = readAiLines([
      { accountCode: "5310", debit: 28000, credit: 0, taxCategory: "purchase_10" },
      { accountCode: "1700", debit: 2800, credit: 0, taxCategory: "でたらめ" },
      { accountCode: "1120", debit: 0, credit: 30800, subAccount: " " },
      { accountCode: "", debit: 100, credit: 0 },
      { accountCode: "9999", debit: 100, credit: 100 },
    ]);
    expect(lines).toEqual([
      { accountCode: "5310", debit: 28000, credit: 0, taxCategory: "purchase_10", subAccount: null },
      { accountCode: "1700", debit: 2800, credit: 0, taxCategory: null, subAccount: null },
      { accountCode: "1120", debit: 0, credit: 30800, taxCategory: null, subAccount: null },
    ]);
    expect(readAiLines("x")).toEqual([]);
  });
});

describe("checkStatementVoucher", () => {
  const bank = (code: string) => code === "1120";
  const l = (accountCode: string, debit: number, credit: number) => ({ accountCode, debit, credit, taxCategory: null, subAccount: null });
  it("合っていれば null", () => {
    expect(checkStatementVoucher([l("2400", 55_000, 0), l("2410", 3_063, 0), l("1120", 0, 58_063)], 58_063, "out", bank)).toBeNull();
    expect(checkStatementVoucher([l("1120", 1_232_000, 0), l("1150", 0, 1_232_000)], 1_232_000, "in", bank)).toBeNull();
  });
  it("給与のように、総額で立てて手取りを払う仕訳も合っている（預金の行が明細の金額なら）", () => {
    expect(checkStatementVoucher([l("5200", 900_000, 0), l("2400", 0, 190_000), l("1120", 0, 710_000)], 710_000, "out", bank)).toBeNull();
  });
  it("貸借が合わない・預金の行が明細の金額と違う・預金の行が無いときは理由を返す", () => {
    expect(checkStatementVoucher([l("5310", 28_000, 0), l("1120", 0, 30_800)], 30_800, "out", bank)).toMatch(/合いません/);
    expect(checkStatementVoucher([l("5310", 30_000, 0), l("1120", 0, 30_000)], 30_800, "out", bank)).toMatch(/支払元/);
    expect(checkStatementVoucher([l("5310", 30_800, 0), l("1100", 0, 30_800)], 30_800, "out", bank)).toMatch(/支払元/);
    expect(checkStatementVoucher([l("1120", 0, 30_800)], 30_800, "out", bank)).toMatch(/そろって/);
  });
});

describe("findSameMoneyEntry", () => {
  const bank = (code: string) => code === "1120";
  it("同じ日・同じ向き・同じ金額の預金の行がある仕訳を見つける", () => {
    const payroll: PastEntry = {
      date: "2026-03-25",
      description: "3月分 給与",
      lines: [line("5200", "給料手当", 900_000, 0), line("2400", "預り金", 0, 190_000), line("1120", "普通預金", 0, 710_000)],
    };
    expect(findSameMoneyEntry([payroll], "2026-03-25", 710_000, "out", bank)?.description).toBe("3月分 給与");
  });
  it("日・向き・金額のどれかが違えば別の取引", () => {
    const e: PastEntry = { date: "2026-03-25", description: "x", lines: [line("5200", "給料手当", 710_000, 0), line("1120", "普通預金", 0, 710_000)] };
    expect(findSameMoneyEntry([e], "2026-03-26", 710_000, "out", bank)).toBeNull();
    expect(findSameMoneyEntry([e], "2026-03-25", 710_000, "in", bank)).toBeNull();
    expect(findSameMoneyEntry([e], "2026-03-25", 700_000, "out", bank)).toBeNull();
  });
});

describe("findSameMoneyEntry（何本かの合計）", () => {
  const bank = (code: string) => code === "1120";
  const pay = (name: string, net: number): PastEntry => ({
    date: "2026-03-25",
    description: `2026-03 給与 ${name}`,
    lines: [line("5200", "給料手当", net + 50_000, 0), line("2400", "預り金", 0, 50_000), line("1120", "普通預金", 0, net)],
  });
  it("1人1本の給与の仕訳の合計が、通帳の「給与振込 3名」と同じなら入力済み", () => {
    const r = findSameMoneyEntry([pay("花子", 230_000), pay("次郎", 240_000), pay("一郎", 240_000)], "2026-03-25", 710_000, "out", bank);
    expect(r?.description).toBe("2026-03 給与 花子 ほか2件（合計が同じ）");
  });
  it("どの組み合わせでも合わなければ入力済みではない", () => {
    expect(findSameMoneyEntry([pay("花子", 230_000), pay("次郎", 240_000)], "2026-03-25", 710_000, "out", bank)).toBeNull();
  });
});

describe("fixConsumptionTax", () => {
  const l = (name: string, debit: number, credit: number, taxCategory: string | null = null) => ({ name, debit, credit, taxCategory });
  const isTax = (x: { name: string }) => /仮払消費税|仮受消費税/.test(x.name);
  it("AIの1円のずれを直す（税込の合計は変えない）", () => {
    const r = fixConsumptionTax([l("水道光熱費", 13550, 0, "purchase_10"), l("仮払消費税", 1356, 0), l("普通預金", 0, 14906)], isTax);
    expect(r.map((x) => [x.debit, x.credit])).toEqual([[13551, 0], [1355, 0], [0, 14906]]);
    const s = fixConsumptionTax([l("普通預金", 129700, 0), l("売上高", 0, 117909, "sales_10"), l("仮受消費税", 0, 11791)], isTax);
    expect(s.map((x) => x.credit)).toEqual([0, 117910, 11790]);
  });
  it("合っているとき・大きく違うとき・税の行が無いとき・行が複数のときは触らない", () => {
    const ok = [l("水道光熱費", 28000, 0, "purchase_10"), l("仮払消費税", 2800, 0), l("普通預金", 0, 30800)];
    expect(fixConsumptionTax(ok, isTax)).toBe(ok);
    const far = [l("租税公課", 30000, 0, "purchase_10"), l("仮払消費税", 500, 0), l("普通預金", 0, 30500)];
    expect(fixConsumptionTax(far, isTax)).toBe(far);
    const gross = [l("水道光熱費", 30800, 0, "purchase_10"), l("普通預金", 0, 30800)];
    expect(fixConsumptionTax(gross, isTax)).toBe(gross);
  });
});

describe("splitConsumptionTax", () => {
  type L = { name: string; debit: number; credit: number; taxCategory: string | null };
  const l = (name: string, debit: number, credit: number, taxCategory: string | null = null): L => ({ name, debit, credit, taxCategory });
  const isTax = (x: L) => /仮払消費税|仮受消費税/.test(x.name);
  const make = (side: "debit" | "credit", n: number) => (side === "debit" ? l("仮払消費税", n, 0) : l("仮受消費税", 0, n));
  it("税込の1行を、税抜と消費税に分ける", () => {
    expect(splitConsumptionTax([l("普通預金", 330000, 0), l("売上高", 0, 330000, "sales_10")], isTax, make).map((x) => [x.name, x.debit, x.credit])).toEqual([
      ["普通預金", 330000, 0],
      ["売上高", 0, 300000],
      ["仮受消費税", 0, 30000],
    ]);
    expect(splitConsumptionTax([l("外注費", 45000, 0, "purchase_10"), l("普通預金", 0, 45000)], isTax, make).map((x) => x.debit)).toEqual([40910, 4090, 0]);
  });
  it("もう分けてある・税率の無い区分・経過措置・返品は触らない", () => {
    for (const x of [
      [l("外注費", 40910, 0, "purchase_10"), l("仮払消費税", 4090, 0), l("普通預金", 0, 45000)],
      [l("現金", 10000, 0), l("普通預金", 0, 10000)],
      [l("租税公課", 1000, 0, "purchase_out_of_scope"), l("普通預金", 0, 1000)],
      [l("外注費", 45000, 0, "purchase_10_trans_70"), l("普通預金", 0, 45000)],
      [l("売上高", 1100, 0, "sales_10"), l("普通預金", 0, 1100)],
    ]) expect(splitConsumptionTax(x, isTax, make)).toBe(x);
  });
});

describe("fixTaxCategory", () => {
  type L = { name: string; debit: number; credit: number; taxCategory: string | null };
  const l = (name: string, debit: number, credit: number, taxCategory: string | null = null): L => ({ name, debit, credit, taxCategory });
  const isTax = (x: L) => /仮払消費税|仮受消費税/.test(x.name);
  it("消費税の行があるのに不課税・空なら、課税の区分に直す", () => {
    expect(fixTaxCategory([l("支払手数料", 50, 0, "purchase_out_of_scope"), l("仮払消費税", 5, 0), l("普通預金", 0, 55)], isTax)[0].taxCategory).toBe("purchase_10");
    expect(fixTaxCategory([l("普通預金", 1100, 0), l("売上高", 0, 1000), l("仮受消費税", 0, 100)], isTax)[1].taxCategory).toBe("sales_10");
  });
  it("合っているとき・消費税の行が無いときは触らない", () => {
    const a = [l("支払手数料", 50, 0, "purchase_10"), l("仮払消費税", 5, 0), l("普通預金", 0, 55)];
    expect(fixTaxCategory(a, isTax)).toBe(a);
    const b = [l("租税公課", 1000, 0, "purchase_out_of_scope"), l("普通預金", 0, 1000)];
    expect(fixTaxCategory(b, isTax)).toBe(b);
  });
});
