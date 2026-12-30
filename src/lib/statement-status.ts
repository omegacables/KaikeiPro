import type { createAdminSupabaseClient } from "@/lib/supabase";
import { summarizeStatement, statementState, type SummaryLine } from "@/lib/statement-lines";

/** 行の処理が全部済んだら、明細書を「処理済み（仕訳済）」にする。残りや確かめる行があれば「要確認」 */
export async function refreshStatementStatus(admin: ReturnType<typeof createAdminSupabaseClient>, receiptId: string): Promise<void> {
  const { data } = await admin.from("statement_lines").select("line_date, amount, status").eq("receipt_id", receiptId);
  const state = statementState(summarizeStatement((data ?? []) as SummaryLine[]));
  if (state === "none") return;
  await admin
    .from("receipts")
    .update({ status: state === "done" ? "journalized" : "reviewed" })
    .eq("id", receiptId);
}
