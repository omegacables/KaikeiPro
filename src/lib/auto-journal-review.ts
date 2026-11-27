type ReviewInput = {
  confidence?: number | null;
  question?: string | null;
  lines: { debit_amount?: number | null; credit_amount?: number | null }[];
};

/**
 * AIが明細（カード・通帳）から自動で作った仕訳に「要確認」を付けるか。
 * 領収書からの仕訳と同じ考え方で、迷い・食い違いがあるときだけ人に回す:
 * AIの自信が低い（0.7未満）・AIが質問を残した・借方と貸方の合計が合わない・合計が明細の金額と合わない。
 */
export function autoJournalNeedsReview(s: ReviewInput, expectedAmount: number): boolean {
  const debit = s.lines.reduce((t, l) => t + (Number(l.debit_amount) || 0), 0);
  const credit = s.lines.reduce((t, l) => t + (Number(l.credit_amount) || 0), 0);
  const balanced = debit > 0 && Math.abs(debit - credit) < 1;
  const matchesStatement = Math.abs(debit - Math.abs(expectedAmount)) < 1;
  const confident = typeof s.confidence === "number" && s.confidence >= 0.7;
  return !confident || Boolean(s.question) || !balanced || !matchesStatement;
}
