/**
 * 受け取った請求書が、受け取った時点で「まだ払っていない」ものかどうか。
 *
 * 請求書の「お振込先」を見て読み取りは支払方法を「振込」にするが、振込はこれから行うもの。
 * 支払期限が書かれた請求書は、受け取った日には払っていないので、
 * 貸方は普通預金ではなく 買掛金（商品の仕入）か 未払金（それ以外）にする。
 * 払ったときに、通帳の取り込みなどで「買掛金・未払金 ／ 普通預金」を別に記帳する。
 *
 * 支払期限が無くても、振込先が書かれた請求書は同じ（請求書だけでは、もう振り込んだかは分からない）。
 *
 * 領収書・レシートは払い終わった証拠なので、支払期限が読み取れても未払いにしない。
 */
export function isUnpaidBill(ocr: {
  payment_due_date?: string | null;
  document_type?: string | null;
  payment_method?: string | null;
}): boolean {
  if (ocr.document_type === "receipt") return false;
  if (ocr.payment_method === "bank_transfer" && /^(qualified|category)_invoice$/.test(ocr.document_type ?? "")) return true;
  return !!ocr.payment_due_date && /^\d{4}-\d{2}-\d{2}$/.test(ocr.payment_due_date);
}

/** AIへの決まり: まだ払っていない請求書の貸方 */
export function unpaidBillRule(dueDate?: string | null): string {
  return `この書類は${dueDate ? `支払期限（${dueDate}）のある` : "振込先の書かれた"}請求書で、受け取った時点ではまだ払っていない。支払方法が振込でも、貸方を普通預金・現金にしないこと（払ったときに別の仕訳にする）:
   - 商品・材料の仕入（仕入高）→ 買掛金
   - それ以外の費用 → 未払金`;
}
