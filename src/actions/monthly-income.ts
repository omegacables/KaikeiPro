"use server";

import { createServerSupabaseClient } from "@/lib/supabase";
import { assertClientAccess } from "@/lib/authz";
import { fetchAllRows } from "@/lib/fetch-all";
import { toJstDate } from "@/lib/fiscal";
import { lastMonths, monthlyIncome, type MonthIncome } from "@/lib/monthly-income";

export type MonthlyIncome = {
  /** 今月までの6か月（古い順。最後が今月） */
  months: MonthIncome[];
  /** この6か月より前にしか仕訳が無いとき、仕訳のある最新の日（無ければ null） */
  latestBefore: string | null;
};

/** ダッシュボードの「今月の収支」。会計年度に関係なく、今月までの6か月を返す */
export async function getMonthlyIncome(clientId: string): Promise<MonthlyIncome> {
  await assertClientAccess(clientId);
  const db = await createServerSupabaseClient();
  const months = lastMonths(toJstDate(new Date().toISOString()), 6);
  const from = `${months[0]}-01`;
  const [ly, lm] = months[months.length - 1].split("-").map(Number);
  const to = `${ly}-${String(lm).padStart(2, "0")}-${String(new Date(Date.UTC(ly, lm, 0)).getUTCDate()).padStart(2, "0")}`;
  type Row = {
    debit_amount: number;
    credit_amount: number;
    journal_entries: { id: string; entry_date: string; needs_review: boolean };
    accounts: { account_categories: { type: string } | null } | null;
  };
  const rows = await fetchAllRows<Row>((f, t) =>
    db
      .from("journal_entry_lines")
      .select("id, debit_amount, credit_amount, journal_entries!inner ( id, client_id, entry_date, needs_review ), accounts:account_id ( account_categories:category_id ( type ) )")
      .eq("journal_entries.client_id", clientId)
      .gte("journal_entries.entry_date", from)
      .lte("journal_entries.entry_date", to)
      .order("id")
      .range(f, t) as unknown as PromiseLike<{ data: Row[] | null; error: { message: string } | null }>
  );
  const result = monthlyIncome(
    months,
    rows.map((r) => ({
      entryId: r.journal_entries.id,
      date: r.journal_entries.entry_date,
      type: r.accounts?.account_categories?.type ?? "",
      debit: Number(r.debit_amount) || 0,
      credit: Number(r.credit_amount) || 0,
      needsReview: r.journal_entries.needs_review,
    }))
  );
  let latestBefore: string | null = null;
  if (result.every((m) => m.entries + m.review === 0)) {
    const { data } = await db.from("journal_entries").select("entry_date").eq("client_id", clientId).lt("entry_date", from).order("entry_date", { ascending: false }).limit(1);
    latestBefore = (data?.[0]?.entry_date as string | undefined) ?? null;
  }
  return { months: result, latestBefore };
}
