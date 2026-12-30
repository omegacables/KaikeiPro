/**
 * かんたん画面の「今日やること」。純粋関数。
 * 残っている件数と期限から作り、件数が 0 になったものだけを「完了」にする
 * （押しただけでは完了にしない。残っているのに終わったように見えるのを防ぐ）。
 */

export type SimpleTaxItem = {
  id: string;
  title: string;
  date: string;
  daysUntil: number;
  kind: "settlement" | "filing" | "fixed";
  note?: string;
};

export type SimpleWork = {
  /** 取り込んだまま、まだ読み取っていない書類 */
  unread: number;
  /** 要確認の仕訳 */
  reviewJournals: number;
  /** 要確認の証憑 */
  receipts: number;
  /** 仕訳になっていない銀行・カード明細の行 */
  statementLines: number;
  /** 固定資産に登録するか答えていない提案 */
  assets: number;
  /** 入金の期限を過ぎた請求書 */
  overdueInvoices: number;
  tax: SimpleTaxItem[];
};

export type TodayTask = { key: string; title: string; note: string; count: number; path: string; done: boolean };

/** 「今日やること」に出す期限（残り日数）。これより先のものは税務カレンダーだけに出す */
export const TAX_SOON_DAYS = 14;

const KINDS: { key: Exclude<keyof SimpleWork, "tax">; title: string; note: string; path: string }[] = [
  { key: "unread", title: "取り込んだ書類を処理する", note: "「まとめて自動処理する」を押すとAIが記録にします", path: "/journals" },
  { key: "reviewJournals", title: "要確認の記録を片づける", note: "確かめるまで決算書に入りません", path: "/check" },
  { key: "statementLines", title: "銀行・カード明細を確かめる", note: "まだ記録になっていないか、帳簿と突き合わせていません", path: "/documents?tab=statements" },
  { key: "receipts", title: "証拠書類を確かめる", note: "読み取った内容に、確かめたい所があります", path: "/documents?tab=received" },
  { key: "overdueInvoices", title: "入金が遅れている請求書を確かめる", note: "入金の期限を過ぎています", path: "/documents?tab=issued" },
  { key: "assets", title: "高い買い物を資産に登録する", note: "10万円以上の買い物をAIが見つけました", path: "/assets" },
];

export function daysLabel(days: number): string {
  return days <= 0 ? "今日まで" : `あと${days}日`;
}

/** 残っている作業（件数のあるものだけ）。seenToday は、今日「残っている」として出したことのある key */
export function buildTodayTasks(work: SimpleWork, seenToday: readonly string[]): TodayTask[] {
  const tasks: TodayTask[] = KINDS.filter((k) => work[k.key] > 0 || seenToday.includes(k.key)).map((k) => ({
    key: k.key,
    title: k.title,
    note: work[k.key] > 0 ? k.note : "今日片づけました",
    count: work[k.key],
    path: k.path,
    done: work[k.key] === 0,
  }));
  for (const t of work.tax) {
    if (t.daysUntil > TAX_SOON_DAYS) continue;
    tasks.push({ key: `tax-${t.id}`, title: `「${t.title}」が近い`, note: daysLabel(t.daysUntil), count: 0, path: "/tax-calendar", done: false });
  }
  return tasks;
}

/** 会社の区分に合わない期限を外す（法人に個人の確定申告、個人に「期末から2か月」の法人の期限を出さない） */
export function taxItemsFor<T extends { title: string; kind: SimpleTaxItem["kind"] }>(items: T[], entityType: "individual" | "corporation" | null | undefined): T[] {
  if (entityType === "corporation") return items.filter((i) => !/所得税 確定申告|個人事業者/.test(i.title));
  if (entityType === "individual") return items.filter((i) => i.kind !== "filing");
  return items;
}

export type AccountType = "assets" | "liabilities" | "equity" | "revenue" | "expenses";

/** 科目の並びから、消費税の行の科目を外す（使いみちを知りたい人には要らないため）。消費税だけの仕訳なら残す */
export function withoutTaxAccounts(names: string): string {
  return names.split("・").filter((n) => !/^仮(払|受)消費税$/.test(n)).join("・") || names;
}

/** 1件の仕訳を、借方・貸方を使わずに言い表す */
export function describeEntry(e: { debit: string; credit: string; debitType?: string; creditType?: string }): {
  kind: "out" | "in" | "move";
  label: string;
  parts: { label: string; value: string }[];
} {
  const debit = e.debit || "（未入力）";
  const credit = e.credit || "（未入力）";
  if (e.creditType === "revenue") return { kind: "in", label: "入ったお金", parts: [{ label: "内容", value: credit }, { label: "受け取り方", value: debit }] };
  if (e.debitType === "expenses") return { kind: "out", label: "使ったお金", parts: [{ label: "使いみち", value: debit }, { label: "支払い方", value: credit }] };
  return { kind: "move", label: "お金の移動", parts: [{ label: "どこから", value: credit }, { label: "どこへ", value: debit }] };
}
