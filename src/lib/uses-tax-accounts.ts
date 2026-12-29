import { createAdminSupabaseClient } from "@/lib/supabase";

/**
 * 税抜経理の会社か（仮払消費税・仮受消費税の行を使っているか。仕訳がまだ無い会社は税抜経理とみなす）。
 * 呼ぶ側で、その会社を見てよい人かを先に確かめること。
 */
export async function usesTaxAccounts(clientId: string): Promise<boolean> {
  const admin = createAdminSupabaseClient();
  const taxed = async (name?: string) => {
    let q = admin.from("journal_entry_lines").select("id, journal_entries!inner(client_id), accounts!inner(name)").eq("journal_entries.client_id", clientId);
    if (name) q = q.in("accounts.name", ["仮払消費税", "仮受消費税"]);
    else q = q.or("tax_category.like.*_10*,tax_category.like.*_08*");
    const { data } = await q.limit(1);
    return (data ?? []).length > 0;
  };
  return (await taxed("tax")) || !(await taxed());
}
