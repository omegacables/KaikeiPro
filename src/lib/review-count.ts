"use client";

/**
 * 左のメニュー（プロ画面・顧問先の人）に出す「要確認の証憑」の件数。
 * ダッシュボードと証憑管理は自分で件数を読むので、そこで分かった数を受け取り、二重に読みに行かない。
 */

import { useEffect, useSyncExternalStore } from "react";
import { usePathname } from "next/navigation";
import { getReviewCountsByClient } from "@/actions/receipts";

const FRESH_MS = 20_000;

let state: { clientId: string; count: number } | null = null;
let loadedAt = 0;
const listeners = new Set<() => void>();

export function noteReviewCount(clientId: string, count: number) {
  loadedAt = Date.now();
  if (state?.clientId === clientId && state.count === count) return;
  state = { clientId, count };
  listeners.forEach((l) => l());
}

export function useReviewCount(clientId: string | null): number {
  const pathname = usePathname();
  const current = useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
    () => null
  );
  useEffect(() => {
    if (!clientId || pathname === "/dashboard" || pathname.endsWith("/documents")) return;
    if (state?.clientId === clientId && Date.now() - loadedAt < FRESH_MS) return;
    const startedAt = Date.now();
    getReviewCountsByClient()
      .then((rows) => {
        const row = rows.find((r) => r.client_id === clientId);
        // 読んでいる間に片づけた数が入っていたら、古い数で上書きしない
        if (row && loadedAt < startedAt) noteReviewCount(clientId, row.count);
      })
      .catch(() => {});
  }, [clientId, pathname]);
  return clientId && current?.clientId === clientId ? current.count : 0;
}
