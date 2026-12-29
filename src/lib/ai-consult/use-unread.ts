"use client";

/** 左のメニューの件数：まだ読んでいない税理士の返事（顧問先）と、確認待ちの質問（税理士側） */

import { useEffect, useState } from "react";
import { usePathname } from "next/navigation";
import { getAdvisorPendingCount, getConsultUnread } from "@/actions/ai-consult";

const EVENT = "raqto:consult-changed";
const FRESH_MS = 60_000;

/** 返事を読んだ・送ったあとに呼ぶと、件数を読み直す */
export function noteConsultChanged() {
  window.dispatchEvent(new Event(EVENT));
}

function useCount(key: string | null, load: () => Promise<number>): number {
  const pathname = usePathname();
  const [state, setState] = useState<{ key: string; count: number; at: number } | null>(null);
  useEffect(() => {
    if (!key) return;
    let alive = true;
    const read = () =>
      load()
        .then((count) => alive && setState({ key, count, at: Date.now() }))
        .catch(() => {});
    if (state?.key !== key || Date.now() - state.at > FRESH_MS) read();
    window.addEventListener(EVENT, read);
    return () => {
      alive = false;
      window.removeEventListener(EVENT, read);
    };
    // 画面を移ったときに、古くなっていれば読み直す
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key, pathname]);
  return key && state?.key === key ? state.count : 0;
}

export const useConsultUnread = (clientId: string | null) => useCount(clientId, () => getConsultUnread(clientId!));
export const useAdvisorPending = (enabled: boolean) => useCount(enabled ? "advisor" : null, getAdvisorPendingCount);
