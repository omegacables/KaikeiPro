/**
 * かんたん画面の「お金の記録をつける」。使いみちと支払い方の言葉から、仕訳の行を作る（純粋関数）。
 */

import { defaultTaxCategory, taxCategoryInfo, type TaxCategoryCode } from "@/lib/tax-category";
import { splitConsumptionTax } from "@/lib/bank-reference";

export type EntryKind = "out" | "in";
export type TaxChoice = "10" | "8" | "none";
export type SimpleEntryInput = {
  kind: EntryKind;
  date: string;
  /** 税込の額 */
  amount: number;
  /** 使いみち・内容（勘定科目の名前） */
  account: string;
  /** 支払い方・受け取り方の key */
  method: string;
  tax: TaxChoice;
  memo: string;
};

/** 使いみち・内容。label は経理を知らない人の言葉、account は勘定科目の名前 */
export const PURPOSES: Record<EntryKind, { label: string; account: string }[]> = {
  out: [
    { label: "文房具・消耗品", account: "消耗品費" },
    { label: "電車・タクシー・宿泊", account: "旅費交通費" },
    { label: "ガソリン・駐車場など車のお金", account: "車両費" },
    { label: "電話・ネット・郵便", account: "通信費" },
    { label: "商品や材料の仕入れ", account: "仕入高" },
    { label: "外注した仕事の代金", account: "外注費" },
    { label: "打ち合わせの飲み物・食事", account: "会議費" },
    { label: "取引先との食事・贈り物", account: "接待交際費" },
    { label: "従業員のための費用", account: "福利厚生費" },
    { label: "家賃・駐車場の月極", account: "地代家賃" },
    { label: "電気・ガス・水道", account: "水道光熱費" },
    { label: "広告・チラシ・ホームページ", account: "広告宣伝費" },
    { label: "送料・梱包", account: "荷造運賃" },
    { label: "手数料", account: "支払手数料" },
    { label: "本・新聞", account: "新聞図書費" },
    { label: "研修・セミナー", account: "研修費" },
    { label: "保険", account: "保険料" },
    { label: "修理", account: "修繕費" },
    { label: "印紙・税金", account: "租税公課" },
    { label: "その他", account: "雑費" },
  ],
  in: [
    { label: "売上", account: "売上高" },
    { label: "手数料の収入", account: "受取手数料" },
    { label: "家賃の収入", account: "受取家賃" },
    { label: "預金の利息", account: "受取利息" },
    { label: "その他の収入", account: "雑収入" },
  ],
};

export type Entity = "individual" | "corporation" | null;

export function methodsOf(kind: EntryKind, entity: Entity): { key: string; label: string; account: string }[] {
  if (kind === "in") {
    return [
      { key: "bank", label: "銀行口座に入った", account: "普通預金" },
      { key: "cash", label: "現金で受け取った", account: "現金" },
      { key: "later", label: "あとで受け取る", account: "売掛金" },
    ];
  }
  return [
    { key: "cash", label: "会社の現金", account: "現金" },
    { key: "bank", label: "銀行口座から", account: "普通預金" },
    { key: "card", label: "クレジットカード", account: "未払金" },
    { key: "own", label: "自分のお金で立て替えた", account: entity === "individual" ? "事業主借" : "役員借入金" },
  ];
}

/** 使いみちを選んだときに、最初に選んでおく消費税 */
export function defaultTaxChoice(kind: EntryKind, account: string): TaxChoice {
  const code = defaultTaxCategory(kind === "in" ? "revenue" : "expenses", account);
  return code && (taxCategoryInfo(code)?.rate ?? 0) > 0 ? "10" : "none";
}

function taxCode(kind: EntryKind, account: string, choice: TaxChoice): TaxCategoryCode {
  const side = kind === "in" ? "sales" : "purchase";
  if (choice === "10") return `${side}_10`;
  if (choice === "8") return `${side}_08_reduced`;
  const def = defaultTaxCategory(kind === "in" ? "revenue" : "expenses", account);
  return def && taxCategoryInfo(def)?.rate === 0 ? def : `${side}_out_of_scope`;
}

export type EntryLine = { account: string; debit: number; credit: number; taxCategory: TaxCategoryCode | null };

/** 入力の足りない所。無ければ null */
export function entryProblem(i: SimpleEntryInput, entity: Entity): string | null {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(i.date) || Number.isNaN(Date.parse(i.date))) return "日付を入れてください";
  if (!Number.isInteger(i.amount) || i.amount <= 0) return "金額を入れてください";
  if (!PURPOSES[i.kind]?.some((p) => p.account === i.account)) return i.kind === "in" ? "内容を選んでください" : "使いみちを選んでください";
  if (!methodsOf(i.kind, entity).some((m) => m.key === i.method)) return i.kind === "in" ? "受け取り方を選んでください" : "支払い方を選んでください";
  return null;
}

/** 仕訳の行。税抜経理の会社（splitTax）では、消費税を別の行に分ける */
export function buildEntryLines(i: SimpleEntryInput, entity: Entity, splitTax: boolean): EntryLine[] {
  const method = methodsOf(i.kind, entity).find((m) => m.key === i.method)!;
  const main = { account: i.account, taxCategory: taxCode(i.kind, i.account, i.tax) };
  const other = { account: method.account, taxCategory: null };
  const lines: EntryLine[] =
    i.kind === "out"
      ? [{ ...main, debit: i.amount, credit: 0 }, { ...other, debit: 0, credit: i.amount }]
      : [{ ...other, debit: i.amount, credit: 0 }, { ...main, debit: 0, credit: i.amount }];
  if (!splitTax) return lines;
  return splitConsumptionTax<EntryLine>(
    lines,
    (l) => /^仮(払|受)消費税$/.test(l.account),
    (side, amount) => ({
      account: side === "debit" ? "仮払消費税" : "仮受消費税",
      debit: side === "debit" ? amount : 0,
      credit: side === "credit" ? amount : 0,
      taxCategory: null,
    })
  );
}
