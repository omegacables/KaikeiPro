"use server";

import { assertClientAccess } from "@/lib/authz";
import { createAdminSupabaseClient, createServerSupabaseClient } from "@/lib/supabase";
import { toResult, type ActionResult } from "@/lib/action-result";
import { lockedEntryMessage } from "@/lib/locked-period";
import { taxCategoryInfo } from "@/lib/tax-category";
import { usesTaxAccounts } from "@/lib/uses-tax-accounts";
import { buildEntryLines, entryProblem, type Entity, type SimpleEntryInput } from "@/lib/simple/entry";
import { getLockedPeriods } from "./closing";
import { createJournalEntry } from "./journals";

/** かんたん画面の「お金の記録をつける」を仕訳にして登録する。人が入れたものなので、最初から確認済 */
export async function createSimpleEntry(clientId: string, input: SimpleEntryInput): Promise<ActionResult<{ id: string }>> {
  return toResult(async () => {
    await assertClientAccess(clientId);
    const {
      data: { user },
    } = await (await createServerSupabaseClient()).auth.getUser();
    if (!user) throw new Error("ログインし直してください");

    const admin = createAdminSupabaseClient();
    const { data: client } = await admin.from("clients").select("entity_type").eq("id", clientId).maybeSingle();
    const entity = (client?.entity_type ?? null) as Entity;
    const problem = entryProblem(input, entity);
    if (problem) throw new Error(problem);
    const locked = lockedEntryMessage(input.date, await getLockedPeriods(clientId));
    if (locked) throw new Error(locked);

    const lines = buildEntryLines(input, entity, await usesTaxAccounts(clientId));
    const { data: accounts, error } = await admin
      .from("accounts")
      .select("id, name, client_id")
      .or(`client_id.eq.${clientId},client_id.is.null`)
      .eq("is_active", true)
      .in("name", lines.map((l) => l.account));
    if (error) throw new Error("勘定科目を読み込めませんでした。もう一度押してください");
    const idOf = (name: string) => {
      const same = (accounts ?? []).filter((a) => a.name === name);
      const hit = same.find((a) => a.client_id === clientId) ?? same[0];
      if (!hit) throw new Error(`勘定科目「${name}」が使えません。税理士に確かめてください`);
      return hit.id as string;
    };

    const entry = await createJournalEntry(
      {
        client_id: clientId,
        entry_date: input.date,
        description: input.memo.trim().slice(0, 200) || input.account,
        status: "confirmed",
        source: "manual",
        created_by: user.id,
      },
      lines.map((l) => ({
        account_id: idOf(l.account),
        debit_amount: l.debit,
        credit_amount: l.credit,
        tax_category: l.taxCategory,
        tax_rate: taxCategoryInfo(l.taxCategory)?.rate ?? null,
      }))
    );
    return { id: entry.id };
  });
}
