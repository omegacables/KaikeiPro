/** 未入金の売上請求書（取引先ごとの残り） */
export type OpenSalesInvoice = { partnerId: string; remaining: number };

/**
 * 入金額とぴったり同じ残りの請求書が、1社分だけあればその取引先を返す。
 * 振込名はカタカナ（「カ）サンプルシヨウテン」など）で、漢字の取引先名と文字では一致しないため、
 * 金額を手がかりにする。2社以上に当てはまるときは決めない（取り違えを防ぐ）。
 */
export function partnerByOpenAmount(amount: number, open: OpenSalesInvoice[]): string | null {
  const ids = new Set(open.filter((o) => Math.abs(o.remaining - amount) < 1).map((o) => o.partnerId));
  return ids.size === 1 ? [...ids][0] : null;
}

/** AIの返した取引先の番号（"P3" や 3）を、一覧の中の取引先IDに直す。範囲外・不正なら null */
export function partnerFromAiIndex(raw: unknown, partners: { id: string }[]): string | null {
  const m = String(raw ?? "").match(/^P?(\d+)$/i);
  if (!m) return null;
  const i = Number(m[1]);
  return Number.isInteger(i) && i >= 0 && i < partners.length ? partners[i].id : null;
}
