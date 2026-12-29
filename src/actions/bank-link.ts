"use server";

/** 銀行との連携（明細書の画面の上に出す）。つなぐ入口は /api/bank/gmo-aozora/authorize */

import { createAdminSupabaseClient } from "@/lib/supabase";
import { assertClientAccess, assertClientWriter } from "@/lib/authz";
import { toResult, type ActionResult } from "@/lib/action-result";
import { toJstDate } from "@/lib/fiscal";
import { gmoAllowed, gmoConfig } from "@/lib/bank-api/gmo-aozora";
import { nextDay } from "@/lib/bank-api/lines";
import { loadConnection, syncConnection, type SyncResult } from "@/lib/bank-api/service";

export type BankLink = {
  /** preparing: 銀行との契約・設定がまだ ／ unlinked: つないでいない ／ confirm: 名義を確かめる前 ／ linked ／ reauth: つなぎ直しが要る */
  state: "preparing" | "unlinked" | "confirm" | "linked" | "reauth";
  /** 取り込みを始める日。つなぐ前は、おすすめの日 */
  startDate: string;
  today: string;
  lastSyncedAt: string | null;
  lastError: string | null;
  accounts: { name: string | null; branch: string | null; last4: string | null; balance: number | null; through: string | null; gap: boolean }[];
};

/** もう入っている通帳の、いちばん新しい行の次の日。無ければ今月の1日 */
async function suggestStart(clientId: string, today: string): Promise<string> {
  const { data } = await createAdminSupabaseClient()
    .from("statement_lines")
    .select("line_date, receipts!inner(ocr_result)")
    .eq("client_id", clientId)
    .eq("receipts.ocr_result->>statement_subtype", "bank")
    .not("line_date", "is", null)
    .lte("line_date", today)
    .order("line_date", { ascending: false })
    .limit(1)
    .maybeSingle();
  const last = (data as { line_date: string } | null)?.line_date;
  if (!last) return `${today.slice(0, 7)}-01`;
  const next = nextDay(last);
  return next > today ? today : next;
}

/** この会社で使えないときは null（画面には何も出さない） */
export async function getBankLink(clientId: string): Promise<ActionResult<BankLink | null>> {
  return toResult(async () => {
    await assertClientAccess(clientId);
    if (!gmoAllowed(clientId)) return null;
    const today = toJstDate(new Date().toISOString());
    const base = { startDate: today, today, lastSyncedAt: null, lastError: null, accounts: [] };
    if (!gmoConfig()) return { ...base, state: "preparing" as const };
    const conn = await loadConnection(clientId);
    if (!conn) return { ...base, state: "unlinked" as const, startDate: await suggestStart(clientId, today) };
    return {
      state: conn.needs_reauth ? ("reauth" as const) : conn.last_synced_at ? ("linked" as const) : ("confirm" as const),
      startDate: conn.start_date,
      today,
      lastSyncedAt: conn.last_synced_at,
      lastError: conn.last_error,
      accounts: conn.accounts.map((a) => ({
        name: a.accountName,
        branch: a.branchName,
        last4: a.accountNumber?.slice(-4) ?? null,
        balance: a.balance ?? null,
        through: a.syncedThrough ?? null,
        gap: a.gap ?? false,
      })),
    };
  });
}

export async function syncBankLink(clientId: string): Promise<ActionResult<SyncResult>> {
  return toResult(async () => {
    await assertClientWriter(clientId);
    return syncConnection(clientId);
  });
}

/** つながりを切る（トークンを消す）。取り込んだ明細と仕訳は残る */
export async function disconnectBankLink(clientId: string): Promise<ActionResult<null>> {
  return toResult(async () => {
    const userId = await assertClientWriter(clientId);
    const { error } = await createAdminSupabaseClient({ actorId: userId }).from("bank_connections").delete().eq("client_id", clientId).eq("provider", "gmo_aozora");
    if (error) throw new Error(error.message);
    return null;
  });
}
