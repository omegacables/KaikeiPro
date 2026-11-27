"use server";

import { createServerSupabaseClient, createAdminSupabaseClient } from "@/lib/supabase";
import { assertClientAccess } from "@/lib/authz";
import { classifyEntryLines } from "@/lib/tax-classify-db";
import { isClosingEntry, closingKindOf } from "@/lib/closing-entries";
import { pickDefaultClosingYear, pickPendingClosingYear } from "@/lib/closing-year";
import { currentFiscalStartYear, fiscalRangeFromStartYear } from "@/lib/fiscal";
import type { Database } from "@/types/database";

type FiscalYearRow = Database["public"]["Tables"]["fiscal_years"]["Row"];

export async function getActiveFiscalYear(clientId: string): Promise<FiscalYearRow | null> {
  await assertClientAccess(clientId);
  const supabase = await createServerSupabaseClient();

  // Get the most recent fiscal year (prefer open, then closed)
  const { data, error } = await supabase
    .from("fiscal_years")
    .select("*")
    .eq("client_id", clientId)
    .in("status", ["open", "closed"])
    .order("end_date", { ascending: false })
    .limit(1)
    .maybeSingle();

  if (error) throw new Error(error.message);
  if (data) return data;

  // 会計年度が未登録なら、クライアントの決算月から当期分を自動作成する
  // （fiscal_years はUI上に作成手段がなく、未登録だと決算処理・年度ロックが使えないため）
  const admin = createAdminSupabaseClient();
  const { data: client } = await admin
    .from("clients")
    .select("fiscal_year_start_month")
    .eq("id", clientId)
    .single();
  const startMonth =
    (client as { fiscal_year_start_month?: number } | null)?.fiscal_year_start_month ?? 4;
  const { startDate, endDate } = fiscalRangeFromStartYear(
    startMonth,
    currentFiscalStartYear(startMonth)
  );
  const { data: created, error: insertError } = await admin
    .from("fiscal_years")
    .insert({ client_id: clientId, start_date: startDate, end_date: endDate, status: "open" })
    .select()
    .single();
  if (insertError) throw new Error(insertError.message);
  return created;
}

export interface ClosingEntry {
  id: string;
  date: string;
  description: string;
  debit: string;
  credit: string;
  amount: number;
  type: string;
  status: "confirmed" | "draft";
}

export async function getClosingEntries(
  clientId: string,
  endDate: string
): Promise<ClosingEntry[]> {
  await assertClientAccess(clientId);
  const supabase = await createServerSupabaseClient();

  // 決算日付けの仕訳のうち、決算整理の仕訳（決算処理の画面と、減価償却・貸倒引当金・消費税等・法人税等の画面で作ったもの）
  const { data, error } = await supabase
    .from("journal_entries")
    .select(`
      id,
      entry_date,
      description,
      status,
      source,
      metadata,
      journal_entry_lines (
        debit_amount,
        credit_amount,
        accounts:account_id ( name )
      )
    `)
    .eq("client_id", clientId)
    .eq("entry_date", endDate)
    .order("created_at", { ascending: true });

  if (error) throw new Error(error.message);

  return (data ?? [])
    .filter((e) => isClosingEntry(e.source, e.description))
    .map((entry) => {
      const lines = entry.journal_entry_lines ?? [];
      // 複合仕訳（借方や貸方が2行以上）でも、科目はすべて・金額は合計で出す。
      // 最初の1行だけだと、ほかの科目が見えず金額も少なく出てしまう
      const debitLines = lines.filter((l) => l.debit_amount > 0);
      const creditLines = lines.filter((l) => l.credit_amount > 0);
      const amount = debitLines.reduce((s, l) => s + Number(l.debit_amount), 0);
      const names = (ls: typeof lines) =>
        [...new Set(ls.map((l) => (l.accounts as { name: string } | null)?.name ?? "").filter(Boolean))].join("・");

      const desc = entry.description ?? "";
      // 仕訳追加のときに選んだ種別（metadata.closing_kind）があれば、摘要より優先する
      const stored = (entry.metadata as { closing_kind?: unknown } | null)?.closing_kind;
      const type = closingKindOf(desc, typeof stored === "string" ? stored : null);

      return {
        id: entry.id,
        date: entry.entry_date.replace(/-/g, "/"),
        description: desc,
        debit: names(debitLines),
        credit: names(creditLines),
        amount,
        type,
        status: entry.status === "confirmed" ? "confirmed" as const : "draft" as const,
      };
    });
}

/**
 * 決算処理の画面で使う会計年度の一覧（古い順）と、最初に開く年度。
 * 締めた年度も含める（前期・翌期で行き来して、ロック解除できるように）。
 * 今の年度がまだ無ければ作る（getActiveFiscalYear と同じ）。
 */
export async function getClosingFiscalYears(
  clientId: string
): Promise<{ years: FiscalYearRow[]; defaultId: string | null }> {
  await assertClientAccess(clientId);
  await getActiveFiscalYear(clientId);
  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase
    .from("fiscal_years")
    .select("*")
    .eq("client_id", clientId)
    .order("start_date", { ascending: true });
  if (error) throw new Error(error.message);
  const years = (data ?? []) as FiscalYearRow[];
  const today = new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10); // 日本時間の今日
  return { years, defaultId: pickDefaultClosingYear(years, today)?.id ?? null };
}

/**
 * 決算の画面（固定資産・減価償却、貸倒引当金、消費税・法人税の申告書、決算前チェック、青色申告決算書）で
 * 最初に開く期の期首日（期の指定に使うキー）。
 * 決算処理の画面と同じ決め方で、期末が過ぎたのにまだ締めていない年度があればその期首日を返す。
 * 無ければ null を返し、各画面はこれまでどおり今の期を開く（今の期は年度の記録が無くても期首月から決まるため）。
 * 読むだけなので、getClosingFiscalYears のように今の年度を作ることはしない。
 */
export async function getDefaultClosingPeriodKey(clientId: string): Promise<string | null> {
  await assertClientAccess(clientId);
  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase
    .from("fiscal_years")
    .select("start_date, end_date, status")
    .eq("client_id", clientId);
  if (error) throw new Error(error.message);
  const today = new Date(Date.now() + 9 * 3600_000).toISOString().slice(0, 10); // 日本時間の今日
  return pickPendingClosingYear(data ?? [], today)?.start_date ?? null;
}

/** その顧問先の会計年度（画面で選んだ年度）を引く。無ければ今の年度 */
async function fiscalYearFor(clientId: string, fiscalYearId?: string | null): Promise<FiscalYearRow | null> {
  if (!fiscalYearId) return getActiveFiscalYear(clientId);
  const supabase = await createServerSupabaseClient();
  const { data } = await supabase.from("fiscal_years").select("*").eq("id", fiscalYearId).eq("client_id", clientId).maybeSingle();
  return (data as FiscalYearRow | null) ?? null;
}

export async function updateFiscalYearStatus(
  fiscalYearId: string,
  status: "open" | "closed" | "locked"
) {
  const supabase = await createServerSupabaseClient();
  // この会計年度の顧問先に、操作する人がアクセスできるかを先に確かめる
  const { data: owner } = await supabase.from("fiscal_years").select("client_id").eq("id", fiscalYearId).maybeSingle();
  if (!owner) throw new Error("会計年度が見つかりません");
  await assertClientAccess(owner.client_id as string);
  const { data, error } = await supabase
    .from("fiscal_years")
    .update({ status })
    .eq("id", fiscalYearId)
    .select()
    .single();

  if (error) throw new Error(error.message);
  return data;
}

export type ClosingAdjustmentInput = {
  description: string;
  /** 前払費用・未払費用・引当金・前受収益・棚卸・その他 */
  kind: string;
  debitAccountId: string;
  creditAccountId: string;
  amount: number;
};

/**
 * 決算整理仕訳を1本作る（決算日付け・1借1貸）。
 *   - 科目はこの会社が使える科目だけ（画面で選んだ科目のID）
 *   - 締めた（ロック済みの）年度には作らない
 *   - 棚卸の振替（期首・期末の商品棚卸高）は売り買いではないので、費用・収益の行を消費税の対象外にする。
 *     付けないと仕入高の「課税仕入10%」とみなされ、消費税の計算が狂う
 *   - それ以外は、科目と摘要から税区分を決める（社会保険料は対象外 など）
 *   - 明細の作成に失敗したら、見出しだけの仕訳を残さない
 */
export async function createClosingAdjustment(
  clientId: string,
  input: ClosingAdjustmentInput,
  /** 画面で選んだ会計年度。省けば今の年度 */
  fiscalYearId?: string | null
): Promise<string> {
  await assertClientAccess(clientId);
  const supabase = await createServerSupabaseClient();
  const {
    data: { user },
  } = await supabase.auth.getUser();
  if (!user) throw new Error("認証が必要です");

  const fy = await fiscalYearFor(clientId, fiscalYearId);
  if (!fy) throw new Error("会計年度が見つかりません");
  if (fy.status === "locked") throw new Error("締めた会計年度には決算整理仕訳を追加できません");

  const description = input.description.trim();
  const amount = Math.round(Number(input.amount) || 0);
  if (!description) throw new Error("摘要を入れてください");
  if (amount <= 0) throw new Error("金額を入れてください");
  if (!input.debitAccountId || !input.creditAccountId) throw new Error("借方と貸方の科目を選んでください");
  if (input.debitAccountId === input.creditAccountId) throw new Error("借方と貸方に同じ科目は選べません");

  const { data: accounts, error: accErr } = await supabase
    .from("accounts")
    .select("id, name, account_categories(type)")
    .or(`client_id.eq.${clientId},client_id.is.null`)
    .in("id", [input.debitAccountId, input.creditAccountId]);
  if (accErr) throw new Error(accErr.message);
  const typeOf = new Map(
    (accounts ?? []).map((a) => [a.id as string, (a.account_categories as unknown as { type: string } | null)?.type ?? ""])
  );
  if (!typeOf.has(input.debitAccountId) || !typeOf.has(input.creditAccountId)) {
    throw new Error("この会社の科目ではありません。科目を選び直してください");
  }

  const inventory = input.kind === "棚卸";
  const taxOf = (accountId: string): string | null => {
    if (!inventory) return null; // 下の classifyEntryLines で決める
    const type = typeOf.get(accountId);
    return type === "expenses" ? "purchase_out_of_scope" : type === "revenue" ? "sales_out_of_scope" : null;
  };

  const { data: entry, error: entryErr } = await supabase
    .from("journal_entries")
    .insert({
      client_id: clientId,
      entry_date: fy.end_date,
      description,
      status: "draft",
      source: "closing",
      created_by: user.id,
      // 選んだ種別を残す。一覧の「種別」を摘要の言葉から推し量ると、言葉が無いとき「その他」になってしまうため
      metadata: input.kind?.trim() ? { closing_kind: input.kind.trim() } : null,
    })
    .select("id")
    .single();
  if (entryErr || !entry) throw new Error(entryErr?.message ?? "仕訳の作成に失敗しました");

  const { error: linesErr } = await supabase.from("journal_entry_lines").insert([
    { journal_entry_id: entry.id, account_id: input.debitAccountId, debit_amount: amount, credit_amount: 0, tax_category: taxOf(input.debitAccountId), tax_rate: taxOf(input.debitAccountId) ? 0 : null, sort_order: 0 },
    { journal_entry_id: entry.id, account_id: input.creditAccountId, debit_amount: 0, credit_amount: amount, tax_category: taxOf(input.creditAccountId), tax_rate: taxOf(input.creditAccountId) ? 0 : null, sort_order: 1 },
  ]);
  if (linesErr) {
    await supabase.from("journal_entries").delete().eq("id", entry.id);
    throw new Error(`仕訳明細の作成に失敗しました: ${linesErr.message}`);
  }

  if (!inventory) {
    await classifyEntryLines(supabase, [entry.id]).catch((e) => console.error("[closing] 税区分の判別に失敗:", e));
  }
  return entry.id as string;
}

/**
 * 期間内の取引の仕訳の数（期首日付けの期首残高の仕訳は数えない）。
 * 決算の仕訳を作る前に、取引の無い期（まだ始まったばかりの今の期など）を選んでいないかを確かめるのに使う。
 */
export async function countPeriodTransactions(clientId: string, startDate: string, endDate: string): Promise<number> {
  await assertClientAccess(clientId);
  const supabase = await createServerSupabaseClient();
  const { count, error } = await supabase
    .from("journal_entries")
    .select("id", { count: "exact", head: true })
    .eq("client_id", clientId)
    .gte("entry_date", startDate)
    .lte("entry_date", endDate)
    .not("source", "eq", "closing");
  if (error) throw new Error(error.message);
  return count ?? 0;
}

/**
 * 決算整理の仕訳を「確認済」にする（人が中身を確かめた印。年度締めの前に済ませる）。
 * この顧問先の、今の会計年度の決算日付けの仕訳だけ。締めた（ロック済みの）年度は変えない。
 */
export async function confirmClosingEntries(clientId: string, entryIds: string[], fiscalYearId?: string | null): Promise<number> {
  await assertClientAccess(clientId);
  if (entryIds.length === 0) return 0;
  const fy = await fiscalYearFor(clientId, fiscalYearId);
  if (!fy) throw new Error("会計年度が見つかりません");
  if (fy.status === "locked") throw new Error("締めた会計年度の仕訳は変えられません");
  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase
    .from("journal_entries")
    .update({ status: "confirmed" })
    .eq("client_id", clientId)
    .eq("entry_date", fy.end_date)
    .in("id", entryIds)
    .select("id");
  if (error) throw new Error(error.message);
  return data?.length ?? 0;
}

/** 締めた（ロック済みの）会計年度の期間。画面で、その期間の仕訳に修正・削除のボタンを出さないのに使う */
export async function getLockedPeriods(clientId: string): Promise<{ startDate: string; endDate: string }[]> {
  await assertClientAccess(clientId);
  const supabase = await createServerSupabaseClient();
  const { data, error } = await supabase
    .from("fiscal_years")
    .select("start_date, end_date")
    .eq("client_id", clientId)
    .eq("status", "locked");
  if (error) throw new Error(error.message);
  return (data ?? []).map((r) => ({ startDate: r.start_date as string, endDate: r.end_date as string }));
}
