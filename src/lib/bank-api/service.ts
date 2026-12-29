/**
 * 銀行API（GMOあおぞら）から明細を取り、明細書（receipts と statement_lines）に入れる。
 * 権限は呼ぶ側で確かめる（画面: assertClientWriter ／ 自動: CRON_SECRET）。
 * ここでは仕訳を作らない。仕訳は、これまでの明細書と同じ流れ（processStatementLines）で作る。
 */

import { createAdminSupabaseClient } from "@/lib/supabase";
import { fetchAllRows } from "@/lib/fetch-all";
import { toJstDate } from "@/lib/fiscal";
import type { Json } from "@/types/database";
import { BankApiError, gmoAccounts, gmoAllowed, gmoConfig, gmoRefresh, gmoTransactions, type GmoConfig, type GmoToken } from "./gmo-aozora";
import { byMonth, syncFrom, toBankLines, type BankLine } from "./lines";
import { seal, unseal } from "./seal";

export const GMO_BANK_NAME = "GMOあおぞらネット銀行";
const PROVIDER = "gmo_aozora";

/** 銀行の口座と、どこまで取り込んだか */
export type LinkedAccount = {
  accountId: string;
  branchName: string | null;
  accountNumber: string | null;
  accountName: string | null;
  /** この日の分まで取り込んだ */
  syncedThrough?: string;
  balance?: number;
  /** 残高がつながらない所があった */
  gap?: boolean;
};

export type BankConnection = {
  id: string;
  client_id: string;
  access_token_enc: string;
  refresh_token_enc: string | null;
  expires_at: string;
  accounts: LinkedAccount[];
  start_date: string;
  last_synced_at: string | null;
  last_error: string | null;
  needs_reauth: boolean;
  connected_by: string;
};

const context = (clientId: string) => `${PROVIDER}:${clientId}`;

export async function loadConnection(clientId: string): Promise<BankConnection | null> {
  const { data, error } = await createAdminSupabaseClient().from("bank_connections").select("*").eq("client_id", clientId).eq("provider", PROVIDER).maybeSingle();
  if (error) throw new Error(error.message);
  return data as unknown as BankConnection | null;
}

const sealed = (cfg: GmoConfig, clientId: string, t: GmoToken) => ({
  access_token_enc: seal(t.accessToken, cfg.clientSecret, context(clientId)),
  refresh_token_enc: t.refreshToken ? seal(t.refreshToken, cfg.clientSecret, context(clientId)) : null,
  expires_at: t.expiresAt.toISOString(),
});

/** 銀行で許可されたあとに、つながりを残す。明細はまだ取り込まない（名義を画面で確かめてから） */
export async function saveConnection(cfg: GmoConfig, clientId: string, userId: string, t: GmoToken, startDate: string): Promise<void> {
  const fresh = await gmoAccounts(cfg, t.accessToken);
  if (fresh.length === 0) throw new BankApiError("明細を取り込める普通預金の口座がありませんでした");
  const before = await loadConnection(clientId);
  // つなぎ直しのときは、同じ口座の「どこまで取り込んだか」を引き継ぐ。知らない口座が混ざっていたら、もう一度名義を確かめてもらう
  const known = new Map((before?.accounts ?? []).map((a) => [a.accountId, a]));
  const confirmed = before?.last_synced_at && fresh.every((a) => known.has(a.accountId)) ? before.last_synced_at : null;
  const { error } = await createAdminSupabaseClient({ actorId: userId })
    .from("bank_connections")
    .upsert(
      {
        client_id: clientId,
        provider: PROVIDER,
        ...sealed(cfg, clientId, t),
        accounts: fresh.map((a) => ({ ...known.get(a.accountId), ...a })) as unknown as Json,
        start_date: before?.start_date ?? startDate,
        last_synced_at: confirmed,
        last_error: null,
        needs_reauth: false,
        connected_by: userId,
        connected_at: new Date().toISOString(),
      },
      { onConflict: "client_id,provider" }
    );
  if (error) throw new Error(error.message);
}

const RENEW_BEFORE_MS = 5 * 86_400_000;

/** 使えるアクセストークン。期限が近ければ更新して、すぐに保存する（更新用のトークンは1回で替わることがある） */
async function accessToken(cfg: GmoConfig, conn: BankConnection, force = false): Promise<string> {
  const open = (s: string) => {
    const v = unseal(s, cfg.clientSecret, context(conn.client_id));
    if (v === null) throw new BankApiError("銀行の許可を読み出せませんでした。もう一度つないでください", "reauth");
    return v;
  };
  const left = new Date(conn.expires_at).getTime() - Date.now();
  if (!force && left > RENEW_BEFORE_MS) return open(conn.access_token_enc);
  if (!conn.refresh_token_enc) {
    if (!force && left > 0) return open(conn.access_token_enc);
    throw new BankApiError("銀行の許可の期限が切れました。もう一度つないでください", "reauth");
  }
  let next: GmoToken;
  try {
    next = await gmoRefresh(cfg, open(conn.refresh_token_enc));
  } catch (e) {
    // 銀行が混んでいるだけで、いまのトークンがまだ使えるなら、それで続ける
    if (e instanceof BankApiError && e.kind === "busy" && !force && left > 0) return open(conn.access_token_enc);
    throw e;
  }
  const row = sealed(cfg, conn.client_id, next);
  const patch = { ...row, refresh_token_enc: row.refresh_token_enc ?? conn.refresh_token_enc };
  const { error } = await createAdminSupabaseClient().from("bank_connections").update(patch).eq("id", conn.id);
  if (error) throw new Error(error.message);
  Object.assign(conn, patch);
  return next.accessToken;
}

export type SyncResult = {
  /** 新しく入れた明細の数 */
  added: number;
  /** 新しい明細が入った明細書 */
  receiptIds: string[];
  gap: boolean;
};

/** 明細の置き場所の名前。画像の無い書類は "receipts/" で始める決まり（画像を開く・読み取り直す処理の対象にならない） */
const statementPath = (clientId: string, accountId: string, month: string) => `receipts/bank-api/${PROVIDER}/${clientId}/${accountId}/${month}`;

const accountLabel = (a: LinkedAccount) => (a.accountNumber ? `（口座番号の下4桁 ${a.accountNumber.slice(-4)}）` : "");

async function saveMonth(conn: BankConnection, account: LinkedAccount, month: string, lines: BankLine[]): Promise<{ added: number; receiptId: string | null }> {
  const admin = createAdminSupabaseClient({ actorId: conn.connected_by });
  const clientId = conn.client_id;
  const path = statementPath(clientId, account.accountId, month);

  const { data: found, error: findErr } = await admin.from("receipts").select("id").eq("client_id", clientId).eq("image_path", path).order("uploaded_at").limit(1).maybeSingle();
  if (findErr) throw new Error(findErr.message);
  let receiptId = found?.id as string | undefined;
  const isNew = !receiptId;
  if (!receiptId) {
    const [y, m] = month.split("-");
    const { data, error } = await admin
      .from("receipts")
      .insert({
        client_id: clientId,
        uploaded_by: conn.connected_by,
        image_path: path,
        status: "reviewed",
        direction: "received",
        document_type: "statement",
        original_filename: `${GMO_BANK_NAME} ${y}年${Number(m)}月の明細${accountLabel(account)}`,
        ocr_result: { document_type: "statement", statement_subtype: "bank", statement_issuer: GMO_BANK_NAME, source: "bank_api", confidence: 1 } as unknown as Json,
      })
      .select("id")
      .single();
    if (error) throw new Error(error.message);
    receiptId = data.id as string;
  }

  const { data: last } = await admin.from("statement_lines").select("sort_order").eq("receipt_id", receiptId).order("sort_order", { ascending: false }).limit(1).maybeSingle();
  const base = last ? last.sort_order + 1 : 0;
  const rows = lines.map((l, i) => ({
    receipt_id: receiptId as string,
    client_id: clientId,
    line_date: l.date,
    description: l.description,
    amount: l.amount,
    direction: (l.amount >= 0 ? "deposit" : "withdrawal") as "deposit" | "withdrawal",
    balance_after: l.balance,
    status: "pending" as const,
    sort_order: base + i,
    raw_data: { source: "bank_api", bank_key: l.key } as unknown as Json,
  }));

  let added = 0;
  const { error } = await admin.from("statement_lines").insert(rows);
  if (!error) added = rows.length;
  else if (error.code === "23505") {
    // 一部がもう入っている（人が日付を直した行など）。1行ずつ入れて、入っている行は飛ばす
    for (const row of rows) {
      const { error: e } = await admin.from("statement_lines").insert(row);
      if (!e) added++;
      else if (e.code !== "23505") throw new Error(e.message);
    }
  } else throw new Error(error.message);

  if (added === 0) {
    if (isNew) await admin.from("receipts").delete().eq("id", receiptId);
    return { added, receiptId: null };
  }
  // 前に「処理済み」になっていた明細書に行が増えたら、要確認に戻す
  if (!isNew) await admin.from("receipts").update({ status: "reviewed" }).eq("id", receiptId);
  return { added, receiptId };
}

/** もう入っている明細の鍵 */
async function existingKeys(clientId: string, from: string): Promise<Set<string>> {
  const admin = createAdminSupabaseClient();
  type R = { raw_data: { bank_key?: string } | null };
  const rows = await fetchAllRows<R>(
    (f, t) =>
      admin.from("statement_lines").select("raw_data").eq("client_id", clientId).gte("line_date", from).not("raw_data->>bank_key", "is", null).order("id").range(f, t) as unknown as PromiseLike<{
        data: R[] | null;
        error: { message: string } | null;
      }>
  );
  return new Set(rows.map((r) => r.raw_data?.bank_key).filter((k): k is string => !!k));
}

const LOCK_MS = 5 * 60_000;

/** 銀行から新しい明細を取り込む。2つ同時には動かない */
export async function syncConnection(clientId: string): Promise<SyncResult> {
  const cfg = gmoConfig();
  if (!cfg || !gmoAllowed(clientId)) throw new BankApiError("この会社では、銀行との連携はまだ使えません");
  const admin = createAdminSupabaseClient();
  const now = new Date();
  const { data: locked, error } = await admin
    .from("bank_connections")
    .update({ sync_lock_until: new Date(now.getTime() + LOCK_MS).toISOString() })
    .eq("client_id", clientId)
    .eq("provider", PROVIDER)
    .or(`sync_lock_until.is.null,sync_lock_until.lt.${now.toISOString()}`)
    .select("*")
    .maybeSingle();
  if (error) throw new Error(error.message);
  if (!locked) throw new BankApiError((await loadConnection(clientId)) ? "いま取り込んでいる途中です。少し待ってからもう一度お試しください" : "銀行とつながっていません", "busy");
  const conn = locked as unknown as BankConnection;

  const result: SyncResult = { added: 0, receiptIds: [], gap: false };
  const accounts = conn.accounts.map((a) => ({ ...a }));
  const finish = (patch: { last_synced_at?: string; last_error: string | null; needs_reauth?: boolean }) =>
    admin
      .from("bank_connections")
      .update({ ...patch, accounts: accounts as unknown as Json, sync_lock_until: null })
      .eq("id", conn.id);
  try {
    let token = await accessToken(cfg, conn);
    const today = toJstDate(now.toISOString());
    for (const account of accounts) {
      const from = syncFrom(conn.start_date, account.syncedThrough);
      let txs;
      try {
        txs = await gmoTransactions(cfg, token, account.accountId, from, today);
      } catch (e) {
        // 期限の前でも断られたら、1回だけ更新してやり直す
        if (!(e instanceof BankApiError) || e.kind !== "reauth" || !conn.refresh_token_enc) throw e;
        token = await accessToken(cfg, conn, true);
        txs = await gmoTransactions(cfg, token, account.accountId, from, today);
      }
      const { lines, gap } = toBankLines(account.accountId, txs);
      const have = await existingKeys(clientId, from);
      const fresh = lines.filter((l) => !have.has(l.key));
      for (const [month, part] of byMonth(fresh)) {
        const saved = await saveMonth(conn, account, month, part);
        result.added += saved.added;
        if (saved.receiptId) result.receiptIds.push(saved.receiptId);
      }
      account.syncedThrough = today;
      account.gap = gap;
      if (lines.length) account.balance = lines[lines.length - 1].balance;
      result.gap ||= gap;
    }
    const { error: doneErr } = await finish({ last_synced_at: now.toISOString(), last_error: null, needs_reauth: false });
    if (doneErr) throw new Error(doneErr.message);
    return result;
  } catch (e) {
    const reauth = e instanceof BankApiError && e.kind === "reauth";
    await finish({ last_error: e instanceof BankApiError ? e.message : "明細を取り込めませんでした", ...(reauth ? { needs_reauth: true } : {}) });
    throw e;
  }
}

/** 毎朝の自動の取り込み。名義を確かめて1回取り込んだ会社だけが対象 */
export async function syncAllConnections(): Promise<{ ok: number; failed: number; added: number }> {
  const { data, error } = await createAdminSupabaseClient().from("bank_connections").select("client_id").eq("provider", PROVIDER).eq("needs_reauth", false).not("last_synced_at", "is", null);
  if (error) throw new Error(error.message);
  const sum = { ok: 0, failed: 0, added: 0 };
  for (const { client_id } of data ?? []) {
    if (!gmoAllowed(client_id)) continue;
    try {
      sum.added += (await syncConnection(client_id)).added;
      sum.ok++;
    } catch (e) {
      sum.failed++;
      console.error("[bank-sync]", e instanceof Error ? e.message : e);
    }
  }
  return sum;
}
