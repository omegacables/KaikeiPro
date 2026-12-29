/**
 * AIの取込箱（仕訳入力の「1つの箱」）の決まり（純粋関数）。
 *   - 入れられたファイルの種類の見分け（写真・PDF・表）
 *   - 表（CSV・Excel）の見出し行の位置と、何の表か（仕訳・通帳・カード明細・給与）
 *   - 読み取った証憑と作った仕訳から、利用者に聞くこと（要確認ボックスの質問）を決める
 */

import { isEntertainmentAccount } from "@/lib/entertainment";
import { OCR_REVIEW_CONFIDENCE } from "./auto-approve";
import { amountsMatchDocument } from "@/lib/withholding";

export type InboxFileKind = "image" | "pdf" | "table" | "unsupported";

export function inboxFileKind(name: string, type = ""): InboxFileKind {
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  if (["csv", "tsv", "txt", "xlsx", "xlsm"].includes(ext) || type === "text/csv") return "table";
  if (ext === "pdf" || type === "application/pdf") return "pdf";
  if (["jpg", "jpeg", "png", "webp", "heic", "heif"].includes(ext) || type.startsWith("image/")) return "image";
  return "unsupported";
}

/** 証憑として保存できる大きさ（receipt-storage と同じ） */
export const MAX_DOCUMENT_BYTES = 10 * 1024 * 1024;

/**
 * 1回の処理で仕訳を作る証憑の数（同時に作る）。
 * 1枚の写真に多くのレシートがあるとき、全部の仕訳を1回の処理で作ると処理時間の上限（本番で約5分）で切れるので、
 * 読み取りのあと、この件数ずつ別の処理に分けて作る（1件10〜20秒）。
 */
export const INBOX_JOURNAL_BATCH = 3;

/**
 * サーバーの処理が時間切れ・通信切れで終わったとき、ブラウザに出る英語の決まり文句
 * （"An unexpected response was received from the server." など）を、次にすることが分かる文に直す。
 */
export function friendlyActionError(e: unknown, fallback = "処理に失敗しました"): string {
  const msg = e instanceof Error ? e.message : "";
  if (/unexpected response|failed to fetch|fetch failed|networkerror|load failed|timed? ?out/i.test(msg)) {
    return "処理に時間がかかりすぎたか、通信が切れました。同じファイルをもう一度入れてください（読み取りが済んでいれば、続きから仕訳を作ります）。くり返すときは、1枚の写真に写すレシートを4枚くらいに減らしてください。";
  }
  return msg || fallback;
}

export type TableKind = "journal" | "bank" | "card" | "payroll" | "unknown";

const HEADER_WORDS = /日付|年月日|取引日|利用日|ご利用日|摘要|内容|お取引内容|入金|出金|お預り|お引出|預入|引出|支払|金額|残高|借方|貸方|勘定科目|科目|利用店|ご利用先|基本給|総支給|差引支給/;

/**
 * 見出し行の位置。通帳のCSVは先頭に口座番号や期間の行があることが多いので、
 * 見出しらしい語が2つ以上ある最初の行を見出しとみる（見つからなければ先頭行）。
 */
export function findHeaderRow(grid: string[][], scan = 15): number {
  for (let i = 0; i < Math.min(grid.length, scan); i++) {
    const hits = grid[i].filter((c) => HEADER_WORDS.test(c ?? "")).length;
    if (hits >= 2) return i;
  }
  return 0;
}

/** 見出しから、何の表かを見分ける */
export function classifyTable(header: string[]): TableKind {
  const h = header.join(" ");
  if (/借方/.test(h) && /貸方/.test(h)) return "journal";
  if (/勘定科目/.test(h) && /金額/.test(h)) return "journal";
  if (/基本給|総支給|差引支給|健康保険料/.test(h)) return "payroll";
  if (/(ご)?利用(日|店|先|金額)|カード/.test(h)) return "card";
  if (/入金|出金|お預り|お引出|預入|引出|残高|お支払金額|お預入金額/.test(h)) return "bank";
  return "unknown";
}

/** 表の見出し行を取り除き、空の行を落とす */
export function splitTable(grid: string[][]): { header: string[]; rows: string[][] } {
  const at = findHeaderRow(grid);
  const header = grid[at] ?? [];
  const rows = grid.slice(at + 1).filter((r) => r.some((c) => (c ?? "").trim() !== ""));
  return { header, rows };
}

export type StatementRowLine = {
  date: string | null;
  description: string;
  counterparty: string | null;
  amount: number;
  direction: "deposit" | "withdrawal";
  balanceAfter: number | null;
};

/** 通帳・カード明細のPDFから読んだ行を、銀行CSVと同じ形の表にする（AIの仕訳提案を共通にするため） */
export function statementLinesToTable(lines: StatementRowLine[]): { header: string[]; rows: string[][] } {
  return {
    header: ["日付", "摘要", "取引先", "出金", "入金", "残高"],
    rows: lines.map((l) => [
      l.date ?? "",
      l.description,
      l.counterparty ?? "",
      l.direction === "withdrawal" ? String(Math.abs(l.amount)) : "",
      l.direction === "deposit" ? String(Math.abs(l.amount)) : "",
      l.balanceAfter === null ? "" : String(l.balanceAfter),
    ]),
  };
}

/** 配列を n 件ずつに分ける（AIへの1回の依頼の上限に合わせる） */
export function chunk<T>(arr: T[], n: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < arr.length; i += n) out.push(arr.slice(i, i + n));
  return out;
}

// ---------------------------------------------------------------------------
// 要確認ボックスの質問
// ---------------------------------------------------------------------------

export type InboxReason =
  | "unreadable"
  | "unclear"
  | "low_confidence"
  | "entertainment"
  | "duplicate"
  | "withholding"
  | "unknown_document"
  | "consult"
  | "other";

export const INBOX_REASON_LABELS: Record<InboxReason, string> = {
  unreadable: "読み取れない",
  unclear: "読み取りにくい",
  low_confidence: "用途の確認",
  entertainment: "交際費の人数・相手",
  duplicate: "重複の可能性",
  withholding: "源泉徴収",
  unknown_document: "仕訳にしない書類",
  consult: "相談",
  other: "確認",
};

export type ReviewOcr = {
  date?: string;
  vendor_name?: string;
  amount_total?: number;
  amount_jpy?: number;
  confidence?: number;
  legibility?: "clear" | "partly_unclear" | "unreadable";
  unclear_fields?: string[];
  possible_duplicate?: boolean;
  document_type?: string;
  withholding_tax?: number;
  handwritten?: boolean;
  count_check?: { seen: number; read: number };
  /** 写真の中の何件目か */
  photo_index?: number;
  /** 支払方法が書かれていないので、通帳・カードの明細を待っている（仕訳はまだ作らない） */
  payment_wait?: boolean;
};

export type ReviewJournal = {
  needsReview: boolean;
  description: string | null;
  question?: string | null;
  /** 要確認にした理由（src/lib/auto-approve.ts の書類の理由と、confidence・amount など） */
  reasons?: string[];
  lines: { accountName: string; debit: number; credit: number; entertainmentKind: string | null; attendees: number | null }[];
} | null;

export type ReviewQuestion = { reason: InboxReason; title: string; question: string; options: string[] };

const DOC_LABELS: Record<string, string> = {
  estimate: "見積書",
  contract: "契約書",
  purchase_order: "発注書",
  delivery_note: "納品書",
  goods_receipt: "受領書",
  statement: "明細書",
  other: "その他の書類",
};

const yen = (n: number) => `${Math.round(n).toLocaleString()}円`;

/**
 * 読み取った証憑と作った仕訳から、利用者に聞くことを1つ決める（無ければ null）。
 * いちばん大事なものを先に聞く: 読めない → 重複 → 写真の枚数 → 交際費の人数 → 源泉徴収 → 読み取りにくい・手書き → 科目の迷い → 仕訳にしない書類
 */
export function reviewQuestionFor(p: {
  fileName: string;
  ocr: ReviewOcr | null;
  journal: ReviewJournal;
  perPersonLimit: number;
  underLimitAccount: string;
}): ReviewQuestion | null {
  const o = p.ocr ?? {};
  const amount = o.amount_jpy ?? o.amount_total;
  const who = o.vendor_name ? `「${o.vendor_name}」` : "この証憑";
  const summary = [o.date, o.vendor_name, amount != null ? yen(amount) : null].filter(Boolean).join(" / ");

  if (!p.ocr || o.legibility === "unreadable" || (amount == null && !p.journal)) {
    return {
      reason: "unreadable",
      title: "読み取れませんでした",
      question: `「${p.fileName}」の文字が読み取れませんでした（ぼやけ・暗さ・写りきっていない など）。撮り直した写真を入れるか、日付・支払先・金額・支払方法を教えてください。例:「10月3日 セブンイレブン 1,280円 現金」`,
      options: ["撮り直します", "証憑として保存だけする"],
    };
  }
  if (o.possible_duplicate) {
    return {
      reason: "duplicate",
      title: "重複の可能性",
      question: `${summary} と同じ日付・金額の証憑がすでにあります。二重に取り込んでいませんか？`,
      options: ["別の取引です", "重複しています"],
    };
  }
  if (o.count_check) {
    // 枚数は写真ごとに1回だけ聞く（1件目で聞く）。ほかの件は、ほかに理由があるときだけ下で聞く
    if ((o.photo_index ?? 1) === 1) {
      return {
        reason: "other",
        title: "写真の枚数の確認",
        question: `「${p.fileName}」には${o.count_check.seen}枚写っているように見えますが、${o.count_check.read}件を読み取りました。写っている枚数は${o.count_check.read}枚で合っていますか？`,
        options: [`${o.count_check.read}枚で合っています`, "足りないレシートがあります"],
      };
    }
    if (p.journal?.reasons?.length === 1 && p.journal.reasons[0] === "count") return null;
  }
  const entLine = p.journal?.lines.find((l) => isEntertainmentAccount(l.accountName) && l.entertainmentKind === "dining" && !l.attendees && !(amount != null && amount <= p.perPersonLimit));
  if (entLine) {
    return {
      reason: "entertainment",
      title: "交際費の人数・相手",
      question: `${who}での飲食 ${yen(entLine.debit)} を接待交際費にしました。どなたと何人でしたか？ 取引先との飲食で1人当たり${yen(p.perPersonLimit)}以下なら「${p.underLimitAccount}」にできます（社内の人だけなら除けません）。`,
      options: ["社内の人だけです", "取引先との会食です"],
    };
  }
  if (o.withholding_tax && p.journal && !p.journal.lines.some((l) => /預り金/.test(l.accountName) && l.credit > 0)) {
    // 書類に書いてある事実なので「差し引きますか？」とは聞かない（ふつうは仕訳を作るときに自動で差し引く）
    return {
      reason: "withholding",
      title: "源泉徴収",
      question: `${who}の請求書には源泉徴収税額 ${yen(o.withholding_tax)} が書かれていますが、仕訳で差し引けていません。下のボタンで、差し引いた仕訳に直せます。`,
      options: ["差し引いて直してください"],
    };
  }
  if (!o.date && p.journal?.reasons?.includes("missing")) {
    return {
      reason: "unclear",
      title: "日付の確認",
      question: `${who}（${summary || "内容不明"}）の日付が読み取れませんでした。いつの支払いですか？（例:「10月3日」）`,
      options: [],
    };
  }
  if (o.handwritten) {
    return {
      reason: "unclear",
      title: "手書きの確認",
      question: `${who}は手書きの書類です。読み取った内容は「${summary || "不明"}」です。合っていますか？`,
      options: ["合っています", "違います"],
    };
  }
  if (o.legibility === "partly_unclear" || (o.confidence != null && o.confidence < OCR_REVIEW_CONFIDENCE)) {
    const fields = o.unclear_fields?.length ? `（${o.unclear_fields.join("・")}）` : "";
    return {
      reason: "unclear",
      title: "読み取りにくい箇所",
      question: `${who}は読み取りにくい箇所がありました${fields}。読み取った内容は「${summary || "不明"}」です。合っていますか？`,
      options: ["合っています", "違います"],
    };
  }
  // 要確認の仕訳: 利用者は経理を知らない前提なので、科目の正しさは聞かない。
  // AIの質問（事実を聞くもの）→ 金額が合わない理由 → 用途、の順に、利用者が答えられることだけを聞く
  if (p.journal?.needsReview) {
    if (p.journal.question) {
      return { reason: "low_confidence", title: "確認したいこと", question: p.journal.question, options: [] };
    }
    const debitTotal = p.journal.lines.reduce((s, l) => s + l.debit, 0);
    if (amount != null && !amountsMatchDocument(debitTotal, amount, o.withholding_tax)) {
      return {
        reason: "other",
        title: "金額の確認",
        question: `書類から読み取った合計は ${yen(amount)} ですが、作った仕訳の合計は ${yen(debitTotal)} で合いません。書類に書かれた合計（お支払いの金額）はいくらですか？`,
        options: [`${yen(amount)}です`],
      };
    }
    const main = p.journal.lines.find((l) => l.debit > 0 && !/仮払消費税|仮受消費税/.test(l.accountName));
    return {
      reason: "low_confidence",
      title: "用途の確認",
      question: `「${p.journal.description ?? o.vendor_name ?? "この取引"}」${main ? ` ${yen(main.debit)}` : ""}は、何のための支払いですか？ 一言で教えてください（例:「チラシのデザイン代」「社内で使う文房具」）。いただいた内容で、科目はこちらで決めます。`,
      options: [],
    };
  }
  // 明細を待っている書類は、聞くことが無い（明細が届けば自動で片づく）
  if (!p.journal && o.payment_wait) return null;
  if (!p.journal) {
    const label = DOC_LABELS[o.document_type ?? ""] ?? "書類";
    return {
      reason: "unknown_document",
      title: "仕訳にしない書類",
      question: `${who}は${label}として保存しました。${label}からは仕訳を作っていません。この書類でお金を支払った・受け取った場合は、内容を教えてください。`,
      options: ["仕訳は要りません", "仕訳にしてください"],
    };
  }
  return null;
}
