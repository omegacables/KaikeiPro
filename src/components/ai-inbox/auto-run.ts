"use client";

import {
  autoProcessStatement,
  finishInboxReceipt,
  journalizeInboxReceipts,
  listInboxPendingJournals,
  readInboxReceipt,
  readInboxStatement,
  settleInboxNonTransaction,
  triageInboxDocument,
  type InboxReceiptResult,
} from "@/actions/ai-inbox";
import type { StatementAutoResult } from "@/actions/statement-lines";
import { chunk, INBOX_JOURNAL_BATCH } from "@/lib/inbox";
import { unwrap } from "./unwrap";

/**
 * 取り込んだ書類を、仕訳ができるところまで進める手順。
 * 1回の処理にまとめると本番の時間の上限（約5分）で切れるので、数件ずつ別の処理に分けて画面から順に呼ぶ。
 */

type Progress = (stage: "read" | "journal" | "statement", text?: string) => void;

export type StatementRun = Omit<StatementAutoResult, "remaining"> & { lineCount: number };

/** 通帳・カード明細: 行を読み取り（extract）、自動で仕訳にする */
export async function runStatement(receiptId: string, extract: boolean, onProgress: Progress): Promise<StatementRun> {
  let lineCount = 0;
  if (extract) {
    onProgress("statement");
    lineCount = unwrap(await readInboxStatement(receiptId));
  }
  const total: StatementRun = { confirmed: 0, review: 0, duplicates: 0, held: 0, errors: [], lineCount };
  let done = 0;
  for (;;) {
    onProgress("journal", lineCount > 0 ? `${lineCount}行の取引を読み取りました。仕訳を考えています…${done ? `（${done}行まで済み）` : ""}` : undefined);
    const r = unwrap(await autoProcessStatement(receiptId));
    total.confirmed += r.confirmed;
    total.review += r.review;
    total.duplicates += r.duplicates;
    total.held += r.held;
    total.errors.push(...r.errors);
    const step = r.confirmed + r.review + r.duplicates + r.held;
    done += step;
    // 進まなくなったら止める（同じ行を何度もAIに送り続けない）
    if (r.remaining === 0 || step === 0) return total;
  }
}

/** 明細書の結果を、利用者に見せる文にする */
export function statementMessage(r: StatementRun): string {
  const parts = [
    r.confirmed ? `${r.confirmed}件は仕訳にして処理済みにしました` : null,
    r.review ? `${r.review}件は用途を教えてください（要確認ボックス）` : null,
    r.duplicates ? `${r.duplicates}件はほかの明細書と同じ取引なので除きました` : null,
    r.held ? `${r.held}件は仕訳にしていません（証憑管理の明細書で理由を確かめてください）` : null,
  ].filter(Boolean);
  const head = r.lineCount ? `${r.lineCount}行の取引を読み取りました。` : "";
  return parts.length ? `${head}${parts.join("。")}。` : `${head}新しく仕訳にする行はありませんでした。`;
}

/** 領収書・請求書: 読み取り → 仕訳（数件ずつ）→ 要確認の整理。resume は、読み取りが済んでいて仕訳だけ残っているとき */
export async function runReceipt(
  receiptId: string,
  fileName: string,
  opts: { memo?: string | null; expectedCount?: number | null; resume?: boolean },
  onProgress: Progress
): Promise<InboxReceiptResult[]> {
  const memo = opts.memo ?? null;
  let pending: string[];
  let ocrError: string | null = null;
  if (opts.resume) {
    onProgress("journal");
    pending = unwrap(await listInboxPendingJournals(receiptId));
  } else {
    onProgress("read");
    const read = unwrap(await readInboxReceipt(receiptId, memo, opts.expectedCount));
    pending = read.pending;
    ocrError = read.ocrError;
  }
  let made = 0;
  for (const part of chunk(pending, INBOX_JOURNAL_BATCH)) {
    onProgress(
      "journal",
      pending.length > 1 ? `${pending.length}件の証憑を読み取りました。仕訳を考えています…（${made + 1}〜${made + part.length}件目／${pending.length}件）` : undefined
    );
    // 1回が失敗しても止めない（その証憑は仕訳なしで残り、下の整理で要確認ボックスに入る）
    await journalizeInboxReceipts(part, memo).catch((e) => console.error("[ai-inbox] 仕訳の作成に失敗:", e));
    made += part.length;
  }
  return unwrap(await finishInboxReceipt(receiptId, fileName, ocrError));
}

/** 途中で止まっていた写真・PDFを、種類の見分けからやり直す */
export async function runStuckDocument(receiptId: string, fileName: string, onProgress: Progress): Promise<{ confirmed: number; review: number; waiting: number; other: number }> {
  const pending = unwrap(await listInboxPendingJournals(receiptId));
  if (pending.length === 0) {
    const t = unwrap(await triageInboxDocument(receiptId));
    if (t.kind === "statement") {
      const r = await runStatement(receiptId, true, onProgress);
      return { confirmed: r.confirmed, review: r.review + r.held, waiting: 0, other: r.duplicates };
    }
    if (t.kind === "payroll" || t.kind === "other") {
      unwrap(await settleInboxNonTransaction(receiptId, true));
      return { confirmed: 0, review: 0, waiting: 0, other: 1 };
    }
    const results = await runReceipt(receiptId, fileName, { expectedCount: t.count }, onProgress);
    return tally(results);
  }
  return tally(await runReceipt(receiptId, fileName, { resume: true }, onProgress));
}

function tally(results: InboxReceiptResult[]) {
  const review = results.filter((r) => r.itemId).length;
  const confirmed = results.filter((r) => r.journalEntryId && !r.itemId).length;
  const waiting = results.filter((r) => r.waiting && !r.itemId).length;
  return { confirmed, review, waiting, other: results.length - review - confirmed - waiting };
}
