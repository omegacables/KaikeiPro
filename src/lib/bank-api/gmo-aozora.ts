/**
 * GMOあおぞらネット銀行のオープンAPI（法人口座・見るだけ）。
 *   認可: OAuth 2.0（オープンAPI仕様書 認可編 1.20.0）。求める権限は private:account（口座情報の照会）だけ
 *   照会: 口座一覧・入出金明細。明細は1回500件までで、続きは nextItemKey を付けて取る
 */

const PROD = "https://api.gmo-aozora.com/ganb/api";
// 公式の部品（SDK）の説明では、更新用のトークンをもらうのに offline_access も要る。仕様書には書かれていないため、
// 銀行に確かめてから環境変数 GMO_AOZORA_SCOPE で足せるようにしておく
const SCOPE = "private:account";

export type GmoConfig = { clientId: string; clientSecret: string; redirectUri: string; base: string; scope: string };

/** 設定がそろっていなければ null（画面には「準備中」と出す） */
export function gmoConfig(env: Record<string, string | undefined> = process.env): GmoConfig | null {
  const clientId = env.GMO_AOZORA_CLIENT_ID?.trim();
  const clientSecret = env.GMO_AOZORA_CLIENT_SECRET?.trim();
  const redirectUri = env.GMO_AOZORA_REDIRECT_URI?.trim();
  if (!clientId || !clientSecret || !redirectUri) return null;
  return { clientId, clientSecret, redirectUri, base: (env.GMO_AOZORA_API_BASE?.trim() || PROD).replace(/\/$/, ""), scope: env.GMO_AOZORA_SCOPE?.trim() || SCOPE };
}

/**
 * つないでよい会社か。銀行との契約は「自社の口座」だけなので、許可した会社のIDを環境変数に並べる。
 * お客様の口座につなぐには電子決済等代行業の登録（銀行法52条の61の2）か、登録済みの会社を通すことが要る。
 */
export function gmoAllowed(clientId: string, env: Record<string, string | undefined> = process.env): boolean {
  return (env.GMO_AOZORA_ALLOWED_CLIENTS ?? "").split(",").map((s) => s.trim()).filter(Boolean).includes(clientId);
}

/** 銀行からのエラー。reauth: 許可が切れていて、つなぎ直しが要る */
export class BankApiError extends Error {
  constructor(message: string, readonly kind: "reauth" | "busy" | "other" = "other") {
    super(message);
    this.name = "BankApiError";
  }
}

export function gmoAuthorizeUrl(cfg: GmoConfig, state: string): string {
  const url = new URL(`${cfg.base}/auth/v1/authorization`);
  url.search = new URLSearchParams({ response_type: "code", scope: cfg.scope, client_id: cfg.clientId, state, redirect_uri: cfg.redirectUri }).toString();
  return url.toString();
}

export type GmoToken = { accessToken: string; refreshToken: string | null; expiresAt: Date };

const TIMEOUT_MS = 20_000;

async function call(url: string, init: RequestInit): Promise<Response> {
  try {
    return await fetch(url, { ...init, cache: "no-store", signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch {
    throw new BankApiError("銀行につながりませんでした。時間をおいてもう一度お試しください", "busy");
  }
}

async function token(cfg: GmoConfig, params: Record<string, string>): Promise<GmoToken> {
  const res = await call(`${cfg.base}/auth/v1/token`, {
    method: "POST",
    headers: {
      "content-type": "application/x-www-form-urlencoded",
      authorization: `Basic ${Buffer.from(`${cfg.clientId}:${cfg.clientSecret}`).toString("base64")}`,
    },
    body: new URLSearchParams(params).toString(),
  });
  const body = (await res.json().catch(() => null)) as Record<string, unknown> | null;
  if (!res.ok || typeof body?.access_token !== "string") {
    const code = typeof body?.error === "string" ? body.error : `HTTP ${res.status}`;
    // 中身（トークンなど）は記録に残さず、エラーの種類だけを残す
    console.error("[gmo-aozora] token:", code);
    if (code === "invalid_grant") throw new BankApiError("銀行の許可が切れています。もう一度つないでください", "reauth");
    if (res.status >= 500 || res.status === 429) throw new BankApiError("銀行側が混み合っています。時間をおいてもう一度お試しください", "busy");
    throw new BankApiError(`銀行の許可を確かめられませんでした（${code}）`);
  }
  const seconds = Number(body.expires_in);
  return {
    accessToken: body.access_token,
    refreshToken: typeof body.refresh_token === "string" ? body.refresh_token : null,
    expiresAt: new Date(Date.now() + (Number.isFinite(seconds) && seconds > 0 ? seconds : 3600) * 1000),
  };
}

export const gmoExchangeCode = (cfg: GmoConfig, code: string) => token(cfg, { grant_type: "authorization_code", code, redirect_uri: cfg.redirectUri });
export const gmoRefresh = (cfg: GmoConfig, refreshToken: string) => token(cfg, { grant_type: "refresh_token", refresh_token: refreshToken });

async function get<T>(cfg: GmoConfig, accessToken: string, path: string, query: Record<string, string> = {}): Promise<T> {
  const q = new URLSearchParams(query).toString();
  const res = await call(`${cfg.base}/corporation/v1${path}${q ? `?${q}` : ""}`, {
    headers: { accept: "application/json;charset=UTF-8", "x-access-token": accessToken },
  });
  const body = (await res.json().catch(() => null)) as (T & { errorCode?: string }) | null;
  if (res.ok && body) return body;
  console.error("[gmo-aozora]", path, res.status, body?.errorCode ?? "");
  if (res.status === 401) throw new BankApiError("銀行の許可が切れています。もう一度つないでください", "reauth");
  if (res.status === 429 || res.status >= 500) throw new BankApiError("銀行側が混み合っているか、メンテナンス中です。時間をおいてもう一度お試しください", "busy");
  throw new BankApiError(`銀行から明細を受け取れませんでした（${body?.errorCode ?? `HTTP ${res.status}`}）`);
}

export type GmoAccount = { accountId: string; branchName: string | null; accountNumber: string | null; accountName: string | null };

/** 円の普通預金（01=有利息・02=決済用）だけを返す。明細を取れるのはこの2つだけ */
export async function gmoAccounts(cfg: GmoConfig, accessToken: string): Promise<GmoAccount[]> {
  type Raw = { accountId: string; accountTypeCode: string; branchName?: string; accountNumber?: string; accountName?: string };
  const { accounts } = await get<{ accounts?: Raw[] }>(cfg, accessToken, "/accounts");
  return (accounts ?? [])
    .filter((a) => a.accountTypeCode === "01" || a.accountTypeCode === "02")
    .map((a) => ({ accountId: a.accountId, branchName: a.branchName ?? null, accountNumber: a.accountNumber ?? null, accountName: a.accountName ?? null }));
}

export type GmoTransaction = {
  transactionDate: string;
  valueDate?: string;
  /** 1=入金 2=出金 */
  transactionType: string;
  amount: string;
  remarks?: string;
  balance: string;
  itemKey?: string;
};

const MAX_PAGES = 40;

/** 期間の入出金明細を、古い順に全部取る */
export async function gmoTransactions(cfg: GmoConfig, accessToken: string, accountId: string, from: string, to: string): Promise<GmoTransaction[]> {
  type Page = { hasNext?: boolean; nextItemKey?: string; transactions?: GmoTransaction[] };
  const out: GmoTransaction[] = [];
  let next: string | undefined;
  for (let i = 0; i < MAX_PAGES; i++) {
    const page = await get<Page>(cfg, accessToken, "/accounts/transactions", { accountId, dateFrom: from, dateTo: to, ...(next ? { nextItemKey: next } : {}) });
    out.push(...(page.transactions ?? []));
    if (!page.hasNext) return out;
    if (!page.nextItemKey || page.nextItemKey === next) throw new BankApiError("銀行の明細の続きを受け取れませんでした");
    next = page.nextItemKey;
  }
  throw new BankApiError("明細が多すぎて一度に取り込めません。取り込みを始める日を新しくしてください");
}
