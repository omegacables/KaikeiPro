/**
 * 仕訳の「作成元」の表示名。
 *
 * journal_entries.source は決まった値しか入れられない（データベースの制約）。
 * 請求書・給与台帳・固定資産などの画面から作った仕訳は source が "manual" のままなので、
 * 仕訳帳では「手動」と出て、どこから作ったか追えなかった。
 * そこで metadata.origin に作った画面を残し、表示ではそちらを優先する。
 */

export type JournalOrigin = "invoice" | "payroll" | "asset" | "bad_debt" | "tax" | "allocation";

const SOURCE_LABELS: Record<string, string> = {
  manual: "手入力",
  ai: "AI",
  import: "取込",
  raqto: "受発注",
  bank: "銀行",
  card: "カード",
  payment: "入金消込",
  closing: "決算",
  loan: "借入金",
  api: "外部連携",
  recurring: "定期仕訳",
};

const ORIGIN_LABELS: Record<JournalOrigin, string> = {
  invoice: "請求書",
  payroll: "給与",
  asset: "固定資産",
  bad_debt: "貸倒",
  tax: "税金",
  allocation: "按分",
};

/** metadata から作成元の画面を取り出す（無ければ null） */
export function journalOriginOf(metadata: unknown): JournalOrigin | null {
  const o = (metadata as { origin?: unknown } | null)?.origin;
  return typeof o === "string" && o in ORIGIN_LABELS ? (o as JournalOrigin) : null;
}

/** 作成元の表示名。作った画面が分かればそれを、無ければ source の名前を出す */
export function journalSourceLabel(source: string | null | undefined, metadata?: unknown): string {
  const origin = journalOriginOf(metadata);
  if (origin) return ORIGIN_LABELS[origin];
  return SOURCE_LABELS[source ?? "manual"] ?? (source || "手入力");
}
