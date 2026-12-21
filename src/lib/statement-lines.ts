/**
 * 明細書（通帳・カード明細）の行の決まり。
 *   - 同じ取引かどうか: 画面の写しを何枚も撮ると、前の画面の最後の行が次の画面にも写る。二重に仕訳にしない
 *   - 明細書1枚のまとめ: 一覧に「不明・￥0」ではなく、期間と入金・出金の合計を出す
 */

export type LineIdentity = {
  date: string | null;
  /** 符号付き（+入金 / -出金） */
  amount: number;
  balance: number | null;
  /** 日付欄に印字されているとおりの文字（時刻まで載っていることがある） */
  dateText?: string | null;
};

/** 日付欄の文字から時刻を取り出す（HH:MM または HH:MM:SS）。無ければ null */
export function timeInText(text: string | null | undefined): string | null {
  const m = (text ?? "").normalize("NFKC").match(/(?:^|\D)(\d{1,2}):(\d{2})(?::(\d{2}))?(?!\d)/);
  if (!m) return null;
  return `${m[1].padStart(2, "0")}:${m[2]}${m[3] ? `:${m[3]}` : ""}`;
}

/** 2つの行が同じ取引か。日付と金額が同じでも、時刻か残高で見分けられなければ unknown */
export function compareLines(a: LineIdentity, b: LineIdentity): "same" | "different" | "unknown" {
  if (!a.date || !b.date) return "unknown";
  if (a.date !== b.date || a.amount !== b.amount) return "different";
  const ta = timeInText(a.dateText);
  const tb = timeInText(b.dateText);
  // 秒まであれば、それだけで決まる（残高は読みまちがい・画面の切れ目で欠けることがある）
  if (ta && tb && ta.length === 8 && tb.length === 8) return ta === tb ? "same" : "different";
  if (ta && tb && ta.slice(0, 5) !== tb.slice(0, 5)) return "different";
  if (a.balance !== null && b.balance !== null) return a.balance === b.balance ? "same" : "different";
  return "unknown";
}

/**
 * 画面の写しの端で金額が切れて読めなかった行（金額0）が、ほかの明細書の読めている行と同じ取引か。
 * 金額ではくらべられないので、日付と秒までの時刻が同じときだけ同じとみなす。
 */
export function isCutOffCopy(cut: LineIdentity, full: LineIdentity): boolean {
  const t = timeInText(cut.dateText);
  return cut.amount === 0 && full.amount !== 0 && !!cut.date && cut.date === full.date && !!t && t.length === 8 && t === timeInText(full.dateText);
}

export type StatementSummary = {
  from: string | null;
  to: string | null;
  count: number;
  deposit: number;
  withdrawal: number;
  /** まだ仕訳になっていない行・仕訳にした行・除外した行（重複など） */
  pending: number;
  journalized: number;
  ignored: number;
  /** 仕訳にしたが、用途などを確かめていない行 */
  review: number;
};

export type SummaryLine = { line_date: string | null; amount: number; status: "pending" | "journalized" | "ignored"; needs_review?: boolean };

export function summarizeStatement(lines: SummaryLine[]): StatementSummary {
  const s: StatementSummary = { from: null, to: null, count: lines.length, deposit: 0, withdrawal: 0, pending: 0, journalized: 0, ignored: 0, review: 0 };
  for (const l of lines) {
    if (l.line_date) {
      if (!s.from || l.line_date < s.from) s.from = l.line_date;
      if (!s.to || l.line_date > s.to) s.to = l.line_date;
    }
    if (l.amount >= 0) s.deposit += l.amount;
    else s.withdrawal += -l.amount;
    s[l.status] += 1;
    if (l.status === "journalized" && l.needs_review) s.review += 1;
  }
  return s;
}

/** 明細書1枚の処理の状態。すべての行が片づいていれば done、残りか確かめる行があれば review、行がまだ無ければ none */
export function statementState(s: StatementSummary | null | undefined): "none" | "review" | "done" {
  if (!s || s.count === 0) return "none";
  return s.pending > 0 || s.review > 0 ? "review" : "done";
}

const SUBTYPE_LABELS = { bank: "銀行明細", card: "カード明細", other: "明細書" } as const;

/** 一覧に出す名前（例: 「三井住友銀行の明細」。銀行名が書いてなければ「銀行明細」） */
export function statementTitle(subtype: "bank" | "card" | "other" | undefined, issuer?: string | null): string {
  const name = (issuer ?? "").trim();
  return name ? `${name}の明細` : SUBTYPE_LABELS[subtype ?? "other"];
}

/** 期間の表示（例: 2023/09/01〜2023/09/19）。1日だけならその日 */
export function statementPeriod(s: StatementSummary): string {
  const f = (d: string) => d.replace(/-/g, "/");
  if (!s.from || !s.to) return "日付なし";
  return s.from === s.to ? f(s.from) : `${f(s.from)}〜${f(s.to)}`;
}

const SMALL_KANA: Record<string, string> = { ァ: "ア", ィ: "イ", ゥ: "ウ", ェ: "エ", ォ: "オ", ッ: "ツ", ャ: "ヤ", ュ: "ユ", ョ: "ヨ", ヮ: "ワ" };

/**
 * 通帳の摘要から、同じ相手かをくらべるための鍵を作る。
 * 同じ相手でも「カ）エンコネクト」「カ) エンコネクト」「アンドゥレン」「アンドウ レン」のように表記がゆれるので、
 * 空白・会社の種類・小さいカナの違いをなくす。
 */
export function payeeKey(description: string | null | undefined): string {
  return (description ?? "")
    .normalize("NFKC")
    .replace(/[ァィゥェォッャュョヮ]/g, (c) => SMALL_KANA[c])
    .replace(/振込|振替|フリコミ/g, "")
    .replace(/株式会社|有限会社|合同会社|カブシキガイシヤ|ユウゲンガイシヤ|ゴウドウガイシヤ/g, "")
    .replace(/(^|\s)(カ|ユ|ド|ゼイ|シヤ)\)|\((カ|ユ|ド|ゼイ|シヤ)\)?(?=\s*$)/g, "")
    .replace(/[\s・.,、\-ー_/()]/g, "")
    .toLowerCase();
}
