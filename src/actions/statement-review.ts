"use server";

/** 仕訳になっていない明細の行を、1件ずつ片づける（証憑管理のいちばん上の「確かめる明細」） */

import { assertClientAccess, assertClientWriter } from "@/lib/authz";
import { createAdminSupabaseClient, createServerSupabaseClient } from "@/lib/supabase";
import { fetchAllRows } from "@/lib/fetch-all";
import { toResult, type ActionResult } from "@/lib/action-result";
import { checkPendingLines, entryLabel, NEAR_DAYS, type BookEntry, type LineCheck, type PendingLine } from "@/lib/statement-review";
import { refreshStatementStatus } from "@/lib/statement-status";
import { processStatementLines } from "./statement-lines";
import type { Json } from "@/types/database";
import type { OcrResult } from "@/types/index";

export type StatementReviewItem = {
  id: string;
  receiptId: string;
  date: string | null;
  /** 相手の名前（読み取れていれば）。無ければ摘要 */
  title: string;
  /** 摘要（title と同じなら空） */
  detail: string;
  amount: number;
  direction: "deposit" | "withdrawal";
  check: Exclude<LineCheck, { kind: "booked" }> | { kind: "booked"; date: string; description: string };
};

type Db = Awaited<ReturnType<typeof createServerSupabaseClient>>;
type Page<T> = PromiseLike<{ data: T[] | null; error: { message: string } | null }>;
type Row = {
  id: string;
  receipt_id: string;
  line_date: string | null;
  description: string | null;
  counterparty: string | null;
  amount: number;
  direction: "deposit" | "withdrawal";
  raw_data: Record<string, unknown> | null;
  receipts: { ocr_result: OcrResult | null } | null;
};

const shift = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * 86_400_000).toISOString().slice(0, 10);

async function loadReview(db: Db, clientId: string): Promise<{ rows: Row[]; checks: Map<string, LineCheck> }> {
  const rows = await fetchAllRows<Row>(
    (f, t) =>
      db
        .from("statement_lines")
        .select("id, receipt_id, line_date, description, counterparty, amount, direction, raw_data, receipts:receipt_id ( ocr_result )")
        .eq("client_id", clientId)
        .eq("status", "pending")
        .order("line_date", { ascending: true, nullsFirst: true })
        .order("receipt_id")
        .order("sort_order")
        .order("id")
        .range(f, t) as unknown as Page<Row>
  );
  const dates = rows.map((r) => r.line_date).filter((d): d is string => !!d).sort();
  let entries: BookEntry[] = [];
  let taken = new Set<string>();
  if (dates.length) {
    const from = shift(dates[0], -NEAR_DAYS);
    const to = shift(dates[dates.length - 1], NEAR_DAYS);
    type E = {
      id: string;
      entry_date: string;
      description: string | null;
      journal_entry_lines: { debit_amount: number | null; credit_amount: number | null; accounts: { code: string; name: string } | null }[] | null;
    };
    const [found, linked] = await Promise.all([
      fetchAllRows<E>(
        (f, t) =>
          db
            .from("journal_entries")
            .select("id, entry_date, description, journal_entry_lines ( debit_amount, credit_amount, accounts:account_id ( code, name ) )")
            .eq("client_id", clientId)
            .gte("entry_date", from)
            .lte("entry_date", to)
            .order("entry_date")
            .order("created_at")
            .order("id")
            .range(f, t) as unknown as Page<E>
      ),
      fetchAllRows<{ journal_entry_id: string }>(
        (f, t) => db.from("statement_lines").select("journal_entry_id").eq("client_id", clientId).not("journal_entry_id", "is", null).order("id").range(f, t) as unknown as Page<{ journal_entry_id: string }>
      ),
    ]);
    taken = new Set(linked.map((l) => l.journal_entry_id));
    entries = found.map((e) => ({
      id: e.id,
      date: e.entry_date,
      description: e.description ?? "",
      lines: (e.journal_entry_lines ?? []).map((l) => ({
        accountCode: l.accounts?.code ?? "",
        accountName: l.accounts?.name ?? "",
        debit: Number(l.debit_amount) || 0,
        credit: Number(l.credit_amount) || 0,
        taxCategory: null,
        subAccount: null,
      })),
    }));
  }
  const lines: PendingLine[] = rows.map((r) => ({
    id: r.id,
    date: r.line_date,
    amount: Number(r.amount) || 0,
    direction: r.direction,
    card: r.receipts?.ocr_result?.statement_subtype === "card",
    note: typeof r.raw_data?.auto_note === "string" ? r.raw_data.auto_note : null,
  }));
  return { rows, checks: checkPendingLines(lines, entries, taken) };
}

export async function getStatementReview(clientId: string): Promise<ActionResult<StatementReviewItem[]>> {
  return toResult(async () => {
    await assertClientAccess(clientId);
    const { rows, checks } = await loadReview(await createServerSupabaseClient(), clientId);
    return rows.map((r) => {
      const c = checks.get(r.id)!;
      const title = r.counterparty?.trim() || r.description?.trim() || "";
      const detail = r.description?.trim() ?? "";
      return {
        id: r.id,
        receiptId: r.receipt_id,
        date: r.line_date,
        title,
        detail: detail === title ? "" : detail,
        amount: Number(r.amount) || 0,
        direction: r.direction,
        check: c.kind === "booked" ? { kind: "booked" as const, date: c.entry.date, description: entryLabel(c.entry) } : c,
      };
    });
  });
}

type Admin = ReturnType<typeof createAdminSupabaseClient>;

async function refreshAll(admin: Admin, receiptIds: string[]) {
  for (const id of new Set(receiptIds)) await refreshStatementStatus(admin, id);
}

/** 同じ仕訳がもう帳簿にある行を、その仕訳とつないで片づける。仕訳は作らず、変えもしない。つないだ行の数を返す */
export async function linkBookedLines(clientId: string, lineIds: string[]): Promise<ActionResult<number>> {
  return toResult(async () => {
    await assertClientWriter(clientId);
    const admin = createAdminSupabaseClient();
    // 画面を開いてから帳簿が変わっていることがあるので、いまの帳簿でもう一度くらべる
    const { rows, checks } = await loadReview(await createServerSupabaseClient(), clientId);
    const want = new Set(lineIds);
    const done: string[] = [];
    try {
      for (const r of rows) {
        const c = checks.get(r.id);
        if (!want.has(r.id) || c?.kind !== "booked") continue;
        const { auto_note: _, ...raw } = r.raw_data ?? {};
        const { data, error } = await admin
          .from("statement_lines")
          // linked_existing: 明細書を消しても、先にあったこの仕訳は消さない（receipts.ts）
          .update({ status: "journalized", journal_entry_id: c.entry.id, raw_data: { ...raw, linked_existing: c.entry.id } as unknown as Json })
          .eq("id", r.id)
          .eq("client_id", clientId)
          .eq("status", "pending")
          .select("id");
        if (error) throw new Error("途中で保存できなくなりました。もう一度押してください");
        if (data?.length) done.push(r.receipt_id);
      }
    } finally {
      await refreshAll(admin, done);
    }
    return done.length;
  });
}

async function pendingLine(clientId: string, lineId: string) {
  await assertClientWriter(clientId);
  const admin = createAdminSupabaseClient();
  const { data } = await admin.from("statement_lines").select("id, receipt_id, direction, raw_data").eq("id", lineId).eq("client_id", clientId).eq("status", "pending").maybeSingle();
  if (!data) throw new Error("この明細は、もう片づいています。画面を読み込み直してください");
  return { admin, line: data as { id: string; receipt_id: string; direction: string; raw_data: Record<string, unknown> | null } };
}

/** 仕訳にしない行にする（除外）。明細書の中の「除外を解除する」で戻せる */
export async function skipStatementLine(clientId: string, lineId: string, reason: "booked" | "unneeded"): Promise<ActionResult<null>> {
  return toResult(async () => {
    const { admin, line } = await pendingLine(clientId, lineId);
    const note = reason === "booked" ? "もう帳簿にあるため、仕訳にしませんでした" : "仕訳にしないことにしました";
    const { error } = await admin
      .from("statement_lines")
      .update({ status: "ignored", raw_data: { ...(line.raw_data ?? {}), auto_note: note } as unknown as Json })
      .eq("id", lineId);
    if (error) throw new Error("保存できませんでした。もう一度押してください");
    await refreshStatementStatus(admin, line.receipt_id);
    return null;
  });
}

/** 行を仕訳にする。作れなかったときは、その理由を返す。review: 用途をまだ聞いている（要確認に入った） */
export async function recordStatementLine(clientId: string, lineId: string): Promise<ActionResult<{ review: boolean }>> {
  return toResult(async () => {
    const { admin, line } = await pendingLine(clientId, lineId);
    const res = await processStatementLines(line.receipt_id, [lineId]);
    if (res.held > 0) {
      const { data } = await admin.from("statement_lines").select("raw_data").eq("id", lineId).maybeSingle();
      throw new Error((data?.raw_data as { auto_note?: string } | null)?.auto_note ?? "仕訳を作れませんでした。もう一度押してください");
    }
    return { review: res.review > 0 };
  });
}

/** 読み取れなかった日付・金額を、人が入れる */
export async function fixStatementLine(clientId: string, lineId: string, date: string, amount: number, direction: "deposit" | "withdrawal"): Promise<ActionResult<null>> {
  return toResult(async () => {
    const { admin, line } = await pendingLine(clientId, lineId);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(date))) throw new Error("日付を入れてください");
    if (!Number.isInteger(amount) || amount <= 0) throw new Error("金額を入れてください");
    if (direction !== "deposit" && direction !== "withdrawal") throw new Error("入金か出金かを選んでください");
    // 理由を残しておく（空にすると、「まとめて自動処理」が人の返事を待たずに仕訳にしてしまう）
    const raw = { ...(line.raw_data ?? {}), auto_note: "日付と金額を入れ直しました" };
    const { error } = await admin
      .from("statement_lines")
      .update({ line_date: date, amount: direction === "deposit" ? amount : -amount, direction, raw_data: raw as unknown as Json })
      .eq("id", lineId);
    if (error) throw new Error("保存できませんでした。もう一度押してください");
    return null;
  });
}
