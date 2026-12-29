"use server";

import { assertClientWriter } from "@/lib/authz";
import { createServerSupabaseClient } from "@/lib/supabase";
import { toResult, type ActionResult } from "@/lib/action-result";
import type { Json } from "@/types/database";
import { confirmJournalEntry } from "./journals";

/** 1件の仕訳を「これでよい」にする（理由を日本語で返す） */
export async function approveEntry(entryId: string): Promise<ActionResult<null>> {
  return toResult(async () => {
    await confirmJournalEntry(entryId);
    return null;
  });
}

/**
 * 要確認の証憑を「これでよい」にする。
 * 証憑から作った仕訳があれば、まだ確認済でないものを確認済にする。
 * 仕訳が無い証憑は、人が確かめた日時を読み取り結果の中に残す（表の形は変えない）。
 */
export async function approveReceipt(clientId: string, receiptId: string): Promise<ActionResult<null>> {
  return toResult(async () => {
    await assertClientWriter(clientId);
    const supabase = await createServerSupabaseClient();
    const { data: receipt, error } = await supabase.from("receipts").select("id, ocr_result").eq("id", receiptId).eq("client_id", clientId).maybeSingle();
    if (error || !receipt) throw new Error("書類が見つかりませんでした。画面を読み込み直してください");

    const { data: entries, error: entriesError } = await supabase.from("journal_entries").select("id, status, needs_review").eq("client_id", clientId).eq("receipt_id", receiptId);
    if (entriesError) throw new Error("記録を読み込めませんでした。もう一度押してください");
    for (const e of entries ?? []) if (e.needs_review || e.status === "draft") await confirmJournalEntry(e.id);
    if (entries && entries.length > 0) return null;

    const ocr = (receipt.ocr_result ?? {}) as Record<string, Json>;
    const { data: saved, error: saveError } = await supabase
      .from("receipts")
      .update({ ocr_result: { ...ocr, reviewed_at: new Date().toISOString() } })
      .eq("id", receiptId)
      .select("id");
    if (saveError || !saved?.length) throw new Error("保存できませんでした。もう一度押してください");
    return null;
  });
}
