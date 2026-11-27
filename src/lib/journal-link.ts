/**
 * 仕訳帳でその仕訳を開くリンクと、「元の画面に戻る」ための行き先。
 *
 * 証憑・請求書・固定資産などから仕訳帳へ移ったあと、元の画面に戻れないと
 * どこから来たか分からなくなる。そこで移るときに元の画面のパスを back に入れ、
 * 仕訳帳の上に「← 証憑に戻る」などのボタンを出す。
 */

/** 仕訳帳でその仕訳を開くURL。back には元の画面のパス（クエリ込み）を入れる */
export function journalHref(clientId: string, entryId: string, date: string, back?: string | null): string {
  const q = new URLSearchParams({ tab: "journal", entry: entryId, date: date.replace(/\//g, "-") });
  if (back) q.set("back", back);
  return `/clients/${clientId}/ledgers?${q.toString()}`;
}

const BACK_LABELS: [RegExp, string][] = [
  [/^\/documents\b|^\/receipts\b/, "証憑に戻る"],
  [/^\/invoices\b/, "請求書に戻る"],
  [/^\/assets\b/, "固定資産に戻る"],
  [/^\/tax-return\b|^\/tax\b/, "消費税の画面に戻る"],
];

/**
 * back の値を確かめて、戻り先とボタンの文字にする。
 * 同じ顧問先の画面だけを戻り先にする（よそのサイトや別の顧問先へ飛ばさない）。
 */
export function backTarget(raw: string | null | undefined, clientId: string): { href: string; label: string } | null {
  if (!raw) return null;
  const base = `/clients/${clientId}/`;
  if (!raw.startsWith(base) || raw.includes("//") || raw.includes("\\")) return null;
  const rest = raw.slice(base.length - 1); // "/documents?tab=received"
  if (rest.startsWith("/ledgers")) return null;
  const label = BACK_LABELS.find(([re]) => re.test(rest))?.[1] ?? "元の画面に戻る";
  return { href: raw, label };
}
