import type { createAdminSupabaseClient } from "@/lib/supabase";

type Db = Pick<ReturnType<typeof createAdminSupabaseClient>, "from">;
type AccountLike = { id: string; name: string; client_id: string | null };

/**
 * カード払いの相手科目（未払金）を選ぶ。
 * 経理を知らない人に科目を選ばせないため、カードの登録画面では聞かず、アプリが決める。
 * その会社だけの「未払金」があればそれを、無ければ共通の「未払金」を使う。
 */
export function pickPayableAccount<T extends AccountLike>(accounts: T[]): T | undefined {
  const payables = accounts.filter((a) => a.name === "未払金");
  return payables.find((a) => a.client_id !== null) ?? payables.find((a) => a.client_id === null);
}

/** 会社の「未払金」の科目IDを探す。見つからなければ null */
export async function findPayableAccountId(db: Db, clientId: string): Promise<string | null> {
  const { data } = await db
    .from("accounts")
    .select("id, name, client_id")
    .eq("name", "未払金")
    .eq("is_active", true)
    .or(`client_id.eq.${clientId},client_id.is.null`);
  return pickPayableAccount((data ?? []) as AccountLike[])?.id ?? null;
}
