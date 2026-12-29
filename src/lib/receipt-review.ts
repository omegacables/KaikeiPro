// 証憑（領収書）の「要確認」判定ロジック。
// クライアント側の一覧/詳細表示と、ダッシュボードの集計（サーバー）で
// 同じ基準を使うために共通化する。

// インボイス（適格請求書発行事業者）登録番号の検証
// 正: T + 数字13桁。受領側の仕入税額控除の可否判定に用いる。
export type InvoiceCheck = "valid" | "invalid" | "none";
export function checkInvoiceNumber(num?: string): InvoiceCheck {
  if (!num || !num.trim()) return "none";
  const normalized = num.replace(/[\s-]/g, "").toUpperCase();
  if (/^T\d{13}$/.test(normalized)) return "valid";
  // "T" で始まる＝登録番号を意図した入力だが桁数等が不正 → invalid（要確認）。
  if (/^T/.test(normalized)) return "invalid";
  // "T" で始まらない＝そもそも登録番号ではない（請求書番号・領収書No等）→ none 扱い。
  // 一般の書類番号を「形式不正の登録番号」と誤判定して(要確認)を付けないため。
  return "none";
}

// 「要確認」: インボイス番号だけでなく、OCR読取品質など複数の観点で
// レビューが必要なものを横断的に検知する。理由は複数同時に付き得る。
export const OCR_CONFIDENCE_THRESHOLD = 0.6;
export type ReviewReason = "invoice" | "low_confidence" | "missing_fields" | "needs_review" | "possible_duplicate";
export const reviewReasonLabels: Record<ReviewReason, string> = {
  invoice: "インボイス番号の形式が不正（T＋13桁ではない）",
  low_confidence: "OCRの読取信頼度が低い（手書き・不鮮明など）",
  missing_fields: "必須項目（金額・日付・発行者）が未取得",
  needs_review: "AIが要確認と判定",
  possible_duplicate: "同じ日付・金額の証憑が既に存在（重複の可能性）",
};

/** 要確認の理由を、経理を知らない人にも分かる言い方で。何を見ればよいかまで書く */
export const reviewReasonGuides: Record<ReviewReason, string> = {
  invoice: "インボイスの登録番号の形が正しくありません（正しくは T と13桁の数字）",
  low_confidence: "文字が読み取りにくい書類です。相手・日付・金額が合っているか見てください",
  missing_fields: "金額・日付・相手のどれかが読み取れていません",
  needs_review: "仕訳の内容（使いみちなど）にAIが迷っています",
  possible_duplicate: "同じ日付・金額の書類がほかにもあります。二重でないか見てください",
};

export interface ReviewInput {
  invoiceNumber?: string;
  ocrConfidence?: number;
  amount: number;
  date: string;
  vendor: string;
  needsReview: boolean;
  documentType?: string;
  possibleDuplicate?: boolean;
  /** 仕訳が確認済（自動で処理したか、人が確かめた）。もう確かめなくてよい */
  confirmed?: boolean;
}

export function getReviewReasons(r: ReviewInput, showInvoiceCheck: boolean): ReviewReason[] {
  // 明細書は別フロー（行ごとに仕訳化）のためレビュー判定の対象外
  if (r.documentType === "statement" || r.confirmed) return [];
  const reasons: ReviewReason[] = [];
  if (showInvoiceCheck && checkInvoiceNumber(r.invoiceNumber) === "invalid") reasons.push("invoice");
  if (typeof r.ocrConfidence === "number" && r.ocrConfidence < OCR_CONFIDENCE_THRESHOLD) reasons.push("low_confidence");
  if (!r.amount || r.amount <= 0 || !r.date || !r.vendor || r.vendor === "不明") reasons.push("missing_fields");
  if (r.needsReview) reasons.push("needs_review");
  if (r.possibleDuplicate) reasons.push("possible_duplicate");
  return reasons;
}
