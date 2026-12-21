import { describe, expect, it } from "vitest";
import { journalSide, raqtoAmountsByRate, raqtoJournalLines, type RaqtoAmountItem } from "./raqto-journal";

const SALES = { taxed: "uriage", counter: "urikake" };
const PURCHASE = { taxed: "shiire", counter: "kaikake" };

/** 明細1行（税抜・消費税）。tax を省くと税率で切り捨て */
const item = (tax_rate: number, subtotal: number, tax_amount = Math.trunc((subtotal * tax_rate) / 100)): RaqtoAmountItem => ({
  tax_rate,
  subtotal,
  tax_amount,
});

// 修正前（2026-11-29 より前）の組み立て。明細にマイナスが無いときは結果が同じであることを確かめる
function legacyAmountsByRate(items: RaqtoAmountItem[], total: number) {
  const groups = new Map<number, number>();
  for (const it of items) {
    const rate = Number(it.tax_rate);
    groups.set(rate, (groups.get(rate) ?? 0) + Number(it.subtotal) + Number(it.tax_amount));
  }
  const rows = [...groups.entries()]
    .filter(([, amount]) => amount > 0)
    .sort((a, b) => b[0] - a[0])
    .map(([rate, amount]) => ({ rate, amount }));
  if (rows.length === 0) return [{ rate: 10, amount: total }];
  const diff = total - rows.reduce((acc, r) => acc + r.amount, 0);
  if (diff !== 0) {
    const largest = rows.reduce((a, b) => (b.amount > a.amount ? b : a));
    largest.amount += diff;
    if (rows.some((r) => r.amount <= 0)) return [{ rate: largest.rate, amount: total }];
  }
  return rows;
}

function legacyTaxCategory(kind: "sales" | "purchase", rate: number) {
  const prefix = kind === "sales" ? "sales" : "purchase";
  if (rate === 8) return { code: `${prefix}_08_reduced`, rate: 0.08 };
  if (rate === 0) return { code: `${prefix}_exempt`, rate: 0 };
  return { code: `${prefix}_10`, rate: 0.1 };
}

function legacyJournalLines(
  kind: "sales" | "purchase",
  accounts: { taxed: string; counter: string },
  total: number,
  items: RaqtoAmountItem[]
) {
  const byRate = legacyAmountsByRate(items, total);
  const lines: Array<Record<string, unknown>> = [];
  if (kind === "sales") {
    lines.push({ account_id: accounts.counter, debit_amount: total, credit_amount: 0, sort_order: 0 });
    byRate.forEach(({ rate, amount }, i) => {
      const tax = legacyTaxCategory("sales", rate);
      lines.push({ account_id: accounts.taxed, debit_amount: 0, credit_amount: amount, tax_category: tax.code, tax_rate: tax.rate, sort_order: i + 1 });
    });
  } else {
    byRate.forEach(({ rate, amount }, i) => {
      const tax = legacyTaxCategory("purchase", rate);
      lines.push({ account_id: accounts.taxed, debit_amount: amount, credit_amount: 0, tax_category: tax.code, tax_rate: tax.rate, sort_order: i });
    });
    lines.push({ account_id: accounts.counter, debit_amount: 0, credit_amount: total, sort_order: lines.length });
  }
  return lines;
}

/** 決まった順に乱数を出す（テストの結果を毎回同じにする） */
function random(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}
const RATES = [10, 8, 0];

describe("raqtoAmountsByRate", () => {
  it("マイナスになった税率も、その税率の行として残す（ほかの税率に混ぜない）", () => {
    expect(raqtoAmountsByRate([item(10, 50_000), item(8, -1_000)], 53_920)).toEqual([
      { rate: 10, amount: 55_000 },
      { rate: 8, amount: -1_080 },
    ]);
  });

  it("明細が無いときは帳票合計を10%の1行（マイナスでも）", () => {
    expect(raqtoAmountsByRate([], -5_000)).toEqual([{ rate: 10, amount: -5_000 }]);
  });

  it("差額は金額（絶対値）の最も大きい税率に寄せる", () => {
    expect(raqtoAmountsByRate([item(10, -10_000), item(8, 2_000)], -8_839)).toEqual([
      { rate: 10, amount: -11_000 + 1 },
      { rate: 8, amount: 2_160 },
    ]);
  });

  it("寄せると向きが変わるほどの差なら、帳票合計1行にまとめる", () => {
    expect(raqtoAmountsByRate([item(10, 1_000)], -500)).toEqual([{ rate: 10, amount: -500 }]);
  });
});

describe("journalSide", () => {
  it("プラスはいつもの側、マイナスは逆の側に正の数で", () => {
    expect(journalSide(1_000, "debit")).toEqual({ debit_amount: 1_000, credit_amount: 0 });
    expect(journalSide(-1_000, "debit")).toEqual({ debit_amount: 0, credit_amount: 1_000 });
    expect(journalSide(1_000, "credit")).toEqual({ debit_amount: 0, credit_amount: 1_000 });
    expect(journalSide(-1_000, "credit")).toEqual({ debit_amount: 1_000, credit_amount: 0 });
  });
});

describe("raqtoJournalLines", () => {
  it("同じ税率の値引きは差し引いた1行（売掛金 44,000 / 売上高 44,000）", () => {
    expect(raqtoJournalLines("sales", SALES, 44_000, [item(10, 50_000), item(10, -10_000)])).toEqual([
      { account_id: "urikake", debit_amount: 44_000, credit_amount: 0, sort_order: 0 },
      { account_id: "uriage", debit_amount: 0, credit_amount: 44_000, tax_category: "sales_10", tax_rate: 0.1, sort_order: 1 },
    ]);
  });

  it("8%の返金の行は、8%の売上高の借方（対価の返還）に立てる", () => {
    expect(raqtoJournalLines("sales", SALES, 53_920, [item(10, 50_000), item(8, -1_000)])).toEqual([
      { account_id: "urikake", debit_amount: 53_920, credit_amount: 0, sort_order: 0 },
      { account_id: "uriage", debit_amount: 0, credit_amount: 55_000, tax_category: "sales_10", tax_rate: 0.1, sort_order: 1 },
      { account_id: "uriage", debit_amount: 1_080, credit_amount: 0, tax_category: "sales_08_reduced", tax_rate: 0.08, sort_order: 2 },
    ]);
  });

  it("返金だけの請求書は 売上高（借方）/ 売掛金（貸方）", () => {
    expect(raqtoJournalLines("sales", SALES, -11_000, [item(10, -10_000)])).toEqual([
      { account_id: "urikake", debit_amount: 0, credit_amount: 11_000, sort_order: 0 },
      { account_id: "uriage", debit_amount: 11_000, credit_amount: 0, tax_category: "sales_10", tax_rate: 0.1, sort_order: 1 },
    ]);
  });

  it("受け取った返金の請求書（仕入）は 買掛金（借方）/ 仕入高（貸方＝仕入返還）", () => {
    expect(raqtoJournalLines("purchase", PURCHASE, -2_160, [item(8, -2_000)])).toEqual([
      { account_id: "shiire", debit_amount: 0, credit_amount: 2_160, tax_category: "purchase_08_reduced", tax_rate: 0.08, sort_order: 0 },
      { account_id: "kaikake", debit_amount: 2_160, credit_amount: 0, sort_order: 1 },
    ]);
  });

  it("合計0円で税率どうしが打ち消し合うときは、売掛金の行を作らない", () => {
    expect(raqtoJournalLines("sales", SALES, 0, [item(10, 1_000), item(8, -1_018, -82)])).toEqual([
      { account_id: "uriage", debit_amount: 0, credit_amount: 1_100, tax_category: "sales_10", tax_rate: 0.1, sort_order: 0 },
      { account_id: "uriage", debit_amount: 1_100, credit_amount: 0, tax_category: "sales_08_reduced", tax_rate: 0.08, sort_order: 1 },
    ]);
  });

  it("全部0円なら行を作らない（仕訳にしない）", () => {
    expect(raqtoJournalLines("sales", SALES, 0, [item(10, 0)])).toEqual([]);
    expect(raqtoJournalLines("purchase", PURCHASE, 0, [])).toEqual([]);
  });

  it("マイナスの無い明細は、修正前と同じ仕訳になる（2万通り）", () => {
    const next = random(20261129);
    for (let n = 0; n < 20_000; n++) {
      const count = Math.floor(next() * 5);
      const items = Array.from({ length: count }, () => {
        const rate = RATES[Math.floor(next() * RATES.length)];
        return item(rate, Math.floor(next() * 200_000));
      });
      const sum = items.reduce((acc, it) => acc + it.subtotal + it.tax_amount, 0);
      // 差額なし・端数の差・大きな差（行の向きが変わるほど）を混ぜる
      const r = next();
      const total = r < 0.6 ? sum : r < 0.85 ? sum + Math.floor(next() * 21) - 10 : Math.floor(next() * 300_000);
      if (total <= 0) continue;
      for (const kind of ["sales", "purchase"] as const) {
        const accounts = kind === "sales" ? SALES : PURCHASE;
        expect(raqtoJournalLines(kind, accounts, total, items)).toEqual(legacyJournalLines(kind, accounts, total, items));
      }
    }
  });

  it("マイナスを含む明細でも、借方と貸方が合い、金額は0以上・片側だけ（2万通り）", () => {
    const next = random(1129);
    for (let n = 0; n < 20_000; n++) {
      const count = Math.floor(next() * 6);
      const items = Array.from({ length: count }, () => {
        const rate = RATES[Math.floor(next() * RATES.length)];
        return item(rate, Math.floor(next() * 200_000) - 100_000);
      });
      const sum = items.reduce((acc, it) => acc + it.subtotal + it.tax_amount, 0);
      const r = next();
      const total = r < 0.6 ? sum : r < 0.85 ? sum + Math.floor(next() * 21) - 10 : Math.floor(next() * 300_000) - 150_000;
      for (const kind of ["sales", "purchase"] as const) {
        const accounts = kind === "sales" ? SALES : PURCHASE;
        const lines = raqtoJournalLines(kind, accounts, total, items);
        let debit = 0;
        let credit = 0;
        let taxedSigned = 0;
        lines.forEach((line, i) => {
          expect(line.sort_order).toBe(i);
          expect(Number.isInteger(line.debit_amount) && Number.isInteger(line.credit_amount)).toBe(true);
          expect(line.debit_amount >= 0 && line.credit_amount >= 0).toBe(true);
          expect(line.debit_amount > 0).not.toBe(line.credit_amount > 0);
          debit += line.debit_amount;
          credit += line.credit_amount;
          if (line.account_id === accounts.taxed) {
            taxedSigned += kind === "sales" ? line.credit_amount - line.debit_amount : line.debit_amount - line.credit_amount;
          }
        });
        expect(debit).toBe(credit);
        // 売上高・仕入高の合計（向きを考えた額）は帳票合計と同じ
        expect(taxedSigned).toBe(total);
        // 売掛金・買掛金の行は合計が0円でないときだけ
        const counter = lines.filter((line) => line.account_id === accounts.counter);
        expect(counter.length).toBe(total === 0 ? 0 : 1);
        // 同じ税区分の行は1つだけ
        const codes = lines.filter((line) => line.tax_category).map((line) => line.tax_category);
        expect(new Set(codes).size).toBe(codes.length);
        // 差額が無ければ、税率ごとの行の額は明細のその税率の合計のまま（ほかの税率に混ぜない）
        if (total === sum && lines.length > 0) {
          for (const line of lines.filter((l) => l.account_id === accounts.taxed)) {
            const rate = line.tax_rate === 0.08 ? 8 : line.tax_rate === 0 ? 0 : 10;
            const group = items.filter((it) => it.tax_rate === rate).reduce((acc, it) => acc + it.subtotal + it.tax_amount, 0);
            const signed = kind === "sales" ? line.credit_amount - line.debit_amount : line.debit_amount - line.credit_amount;
            expect(signed).toBe(group);
          }
        }
      }
    }
  }, 30_000);
});
