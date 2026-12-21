/**
 * AIが作った仕訳を、人の確認なしで「確認済（処理済み）」にしてよいかの決まり。
 *
 * 方針: できる限り自動で処理し、人に聞くのは「書類そのものがあやしい」か「事実が分からない」ときだけにする。
 *   人に聞く: 読めない・ぼやけ・くすみ・かすれ／手書き／写真の枚数が合わない／重複の疑い／日付や金額が無い／
 *             AIの自信が低い・金額が合わない・AIが質問を残した（交際費の人数など）
 *   それ以外は、そのまま確認済にする（試算表にも入る）
 */

/** この自信（0〜1）以上なら、AIの科目をそのまま使う */
export const AUTO_CONFIRM_CONFIDENCE = 0.7;
/** 読み取りの自信がこれより低いと、読み取りにくい書類とみなす（証憑の一覧の「要確認」と同じ基準） */
export const OCR_REVIEW_CONFIDENCE = 0.6;

/** AIの「質問」の欄。質問が無いとき、null ではなく「null」「なし」という文字で返すことがあるので、無しにそろえる */
export function cleanQuestion(q: unknown): string | null {
  const s = typeof q === "string" ? q.trim() : "";
  return !s || /^(null|none|undefined|n\/a|なし|無し|特になし|ありません)[。.]?$/i.test(s) ? null : s;
}

export type DocumentReviewReason = "unreadable" | "unclear" | "handwritten" | "duplicate" | "count" | "missing";

export type DocumentForReview = {
  date?: string | null;
  amount_total?: number | null;
  amount_jpy?: number | null;
  confidence?: number | null;
  legibility?: "clear" | "partly_unclear" | "unreadable";
  handwritten?: boolean;
  possible_duplicate?: boolean;
  /** 写真に写っていると見えた枚数と、読み取れた件数が違うとき */
  count_check?: { seen: number; read: number };
};

/** 書類そのものの理由で、人に確かめてもらうもの（無ければ空） */
export function documentReviewReasons(o: DocumentForReview | null | undefined): DocumentReviewReason[] {
  if (!o) return ["unreadable"];
  const out: DocumentReviewReason[] = [];
  if (o.legibility === "unreadable") out.push("unreadable");
  else if (o.legibility === "partly_unclear" || (typeof o.confidence === "number" && o.confidence < OCR_REVIEW_CONFIDENCE)) out.push("unclear");
  if (o.handwritten) out.push("handwritten");
  if (o.possible_duplicate) out.push("duplicate");
  if (o.count_check) out.push("count");
  if (!o.date || !(o.amount_jpy ?? o.amount_total)) out.push("missing");
  return out;
}

/** 手がかり（過去の似た仕訳・学習）の無い相手との取引で、この額以上なら一度は聞く。まちがえたときの影響が大きいため */
export const ASK_AMOUNT = 1_000_000;

/**
 * 通帳の行の自信を、帳簿の手がかりから下げるか。
 *   - 売掛金・買掛金は、その相手の記録が帳簿にあるときだけ使える（無いのに減らすと残高がマイナスになる）
 *   - 手がかりの無い相手との大きな取引は、売上・外注費などと決めつけない（現金の出し入れは除く）
 */
export function statementConfidence(p: { confidence: number; amount: number; accountNames: string[]; hasSubAccount: boolean; hasEvidence: boolean }): number {
  const low = Math.min(p.confidence, 0.4);
  if (p.hasEvidence) return p.confidence;
  if (!p.hasSubAccount && p.accountNames.some((n) => n === "売掛金" || n === "買掛金")) return low;
  if (p.amount >= ASK_AMOUNT && !p.accountNames.includes("現金")) return low;
  return p.confidence;
}

/**
 * 通帳・カード明細の1行を、どう扱うか。
 *   confirm: 仕訳にして確認済にする
 *   review:  仕訳は作るが、用途を利用者に聞く（要確認）
 *   hold:    仕訳を作らない（借方と貸方が合わない・同じ取引がもう帳簿にあるかもしれない）
 */
export function decideStatementRow(s: { confidence: number; problem: string | null; alreadyBooked: unknown }, force = false): "confirm" | "review" | "hold" {
  if (s.problem) return "hold";
  if (s.alreadyBooked && !force) return "hold";
  return s.confidence >= AUTO_CONFIRM_CONFIDENCE ? "confirm" : "review";
}
