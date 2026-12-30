"use client";

/**
 * かんたん画面の件数と期限（左のメニューの数字・ホーム・月末のまとめ・税務カレンダーで同じものを使う）。
 * プロ画面のダッシュボードと同じ読み取りを1回だけ行い、画面の間で使い回す。
 */

import { useEffect, useSyncExternalStore } from "react";
import { usePathname } from "next/navigation";
import { getPendingWorkByClient } from "@/actions/dashboard";
import { getReviewCountsByClient } from "@/actions/receipts";
import { getInvoiceStatusByClient } from "@/actions/invoices";
import { getTaxCalendar } from "@/actions/clients";
import { listInboxAutoTargets } from "@/actions/ai-inbox";
import { unwrap } from "@/lib/action-result";
import { loadClients } from "@/lib/client-cache";
import { taxItemsFor, type SimpleWork } from "@/lib/simple/tasks";

type State = { clientId: string | null; work: SimpleWork | null; loading: boolean; failed: boolean };

const EMPTY: State = { clientId: null, work: null, loading: true, failed: false };
/** 画面を移ったとき、これより古ければ読み直す（ミリ秒） */
const FRESH_MS = 20_000;

let state: State = EMPTY;
let loadedAt = 0;
let run = 0;
const listeners = new Set<() => void>();

function set(next: State) {
  state = next;
  listeners.forEach((l) => l());
}

async function read(clientId: string): Promise<SimpleWork> {
  const [pending, receipts, invoices, tax, clients, targets] = await Promise.all([
    getPendingWorkByClient(),
    getReviewCountsByClient(),
    getInvoiceStatusByClient(),
    getTaxCalendar(),
    loadClients(),
    listInboxAutoTargets(clientId).then(unwrap),
  ]);
  const p = pending.find((x) => x.client_id === clientId);
  const entityType = clients.find((c) => c.id === clientId)?.entity_type;
  return {
    // 行まで読み取った明細は「銀行・カード明細」で数えるので、ここには入れない
    unread: targets.receipts.length + targets.statements.filter((s) => !s.hasLines).length,
    reviewJournals: p?.needsReviewJournals ?? 0,
    statementLines: p?.pendingStatementLines ?? 0,
    assets: p?.assetSuggestions ?? 0,
    receipts: receipts.find((x) => x.client_id === clientId)?.count ?? 0,
    overdueInvoices: invoices.find((x) => x.client_id === clientId)?.overdueCount ?? 0,
    tax: taxItemsFor(
      tax.filter((t) => !t.client_id || t.client_id === clientId),
      entityType
    ).map((t) => ({ id: t.id, title: t.title, date: t.date, daysUntil: t.days_until, kind: t.kind, note: t.note })),
  };
}

/** 読み直す。片づけたあとにも呼ぶ（数字がすぐ減るように） */
export function refreshSimpleWork(clientId: string) {
  const mine = ++run;
  loadedAt = Date.now();
  const keep = state.clientId === clientId ? state.work : null;
  set({ clientId, work: keep, loading: true, failed: false });
  read(clientId)
    .then((work) => mine === run && set({ clientId, work, loading: false, failed: false }))
    // 読めなかったときに 0 件と見せない（残っているのに「終わった」と思わせないため）
    .catch(() => mine === run && set({ clientId, work: keep, loading: false, failed: true }));
}

/** 証憑管理の画面で分かった要確認の件数を、すぐ左のメニューに出す */
export function noteSimpleReceipts(clientId: string, count: number) {
  if (state.clientId !== clientId || !state.work || state.work.receipts === count) return;
  set({ ...state, work: { ...state.work, receipts: count } });
}

/** 明細のページで分かった、記録になっていない明細の件数を、すぐ左のメニューに出す */
export function noteSimpleStatementLines(clientId: string, count: number) {
  if (state.clientId !== clientId || !state.work || state.work.statementLines === count) return;
  set({ ...state, work: { ...state.work, statementLines: count } });
}

export function useSimpleWork(clientId: string | null): State {
  const pathname = usePathname();
  const current = useSyncExternalStore(
    (l) => {
      listeners.add(l);
      return () => listeners.delete(l);
    },
    () => state,
    () => EMPTY
  );
  useEffect(() => {
    if (!clientId) return;
    if (state.clientId !== clientId || Date.now() - loadedAt > FRESH_MS) refreshSimpleWork(clientId);
  }, [clientId, pathname]);
  return current.clientId === clientId ? current : EMPTY;
}
