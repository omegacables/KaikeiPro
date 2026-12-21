"use client";

import { getClients } from "@/actions/clients";
import { getStatutoryInterestRates } from "@/actions/loans";

/**
 * 画面をまたいで使い回す読み取り専用データのキャッシュ。
 *
 * 顧問先の一覧はヘッダーとサイドバーの両方が、認定利息の利率は
 * 借入金台帳が読んでいた。どれも同じ内容を毎回サーバーへ取りに行っており、
 * ページを開くたびに往復が増えていた。
 *
 * いずれも滅多に変わらないので、タブを開いている間は1回だけ読む。
 * 読み込み中に複数から呼ばれても、同じ約束（Promise）を返して二重取得を防ぐ。
 * 変更後に読み直したい場合は clearClientCache() を呼ぶ。
 *
 * 一覧は「誰が見ているか」で変わるので、ログインした人が変わったら捨てる（setClientCacheUser）。
 * 捨てないと、ログアウトして別の人で入り直したとき、前の人の会社の一覧が残る。
 */

export type CachedClient = { id: string; name: string; fiscal_year_start_month?: number; entity_type?: "individual" | "corporation" | null };

let clientsCache: CachedClient[] | null = null;
let clientsPromise: Promise<CachedClient[]> | null = null;

/** 捨てるたびに増やす。捨てる前に始めた読み込みの結果を、あとから覚えないため */
let generation = 0;
let cacheUser: string | null = null;

/** 読み込みに失敗したとき、もう一度試すまでの待ち時間（ミリ秒） */
const RETRY_WAITS = [600, 2000];

/** ログイン直後は通信が立て込んで失敗することがある。1回の失敗で「会社が無い」と決めず、少し待って試し直す */
async function getClientsWithRetry() {
  for (const wait of RETRY_WAITS) {
    try {
      return await getClients();
    } catch {
      await new Promise((r) => setTimeout(r, wait));
    }
  }
  return getClients();
}

/** ログインした人が決まった・変わった・ログアウトしたときに呼ぶ（AuthProvider から） */
export function setClientCacheUser(userId: string | null) {
  if (cacheUser === userId) return;
  // 最初にログインした人が決まっただけなら、その人の一覧を読んでいるところなので捨てない
  if (cacheUser !== null) clearClientCache();
  cacheUser = userId;
}

export function loadClients(): Promise<CachedClient[]> {
  if (clientsCache) return Promise.resolve(clientsCache);
  if (!clientsPromise) {
    const started = generation;
    clientsPromise = getClientsWithRetry()
      .then((cs) => {
        // 読んでいる間にログインした人が変わったら、この結果は使わず読み直す
        if (started !== generation) return loadClients();
        clientsCache = (cs ?? []).map((c) => ({
          id: c.id as string,
          name: c.name as string,
          fiscal_year_start_month: (c as { fiscal_year_start_month?: number })
            .fiscal_year_start_month,
          entity_type: (c as { entity_type?: "individual" | "corporation" | null }).entity_type ?? null,
        }));
        return clientsCache;
      })
      .catch(() => {
        // 失敗は覚えない。次に呼ばれたらもう一度試す
        if (started === generation) clientsPromise = null;
        return [];
      });
  }
  return clientsPromise;
}

let ratesCache: Record<number, number> | null = null;
let ratesPromise: Promise<Record<number, number>> | null = null;

/** 認定利息の利率（貸付を行った暦年 → 年利%）。年に一度しか変わらない */
export function loadStatutoryRates(): Promise<Record<number, number>> {
  if (ratesCache) return Promise.resolve(ratesCache);
  if (!ratesPromise) {
    ratesPromise = getStatutoryInterestRates()
      .then((rows) => {
        ratesCache = Object.fromEntries(rows.map((r) => [r.loan_year, r.rate]));
        return ratesCache;
      })
      .catch(() => {
        ratesPromise = null;
        return {};
      });
  }
  return ratesPromise;
}

/** 顧問先の追加・改名のあとに呼ぶ */
export function clearClientCache() {
  generation++;
  clientsCache = null;
  clientsPromise = null;
}
