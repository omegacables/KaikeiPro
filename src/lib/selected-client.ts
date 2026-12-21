/**
 * 税理士事務所の人が「いま見ている顧問先」。左のメニューとダッシュボードで同じものを使う。
 * どちらで選んでも、もう片方がすぐに切り替わる（ブラウザに覚えておき、変わったら知らせる）。
 */

import { useCallback, useSyncExternalStore } from "react";
import { scopedGetItem, scopedSetItem } from "@/lib/scoped-storage";

const KEY = "selected_client";
const EVENT = "raqto:selected-client";

export function selectClient(userId: string | null, clientId: string) {
  if (scopedGetItem(userId, KEY) === clientId) return;
  scopedSetItem(userId, KEY, clientId);
  window.dispatchEvent(new Event(EVENT));
}

/** 覚えてある顧問先の id（まだ無ければ null）。別のタブで変えたときも追いかける */
export function useSelectedClient(userId: string | null): string | null {
  const subscribe = useCallback((onChange: () => void) => {
    window.addEventListener(EVENT, onChange);
    window.addEventListener("storage", onChange);
    return () => {
      window.removeEventListener(EVENT, onChange);
      window.removeEventListener("storage", onChange);
    };
  }, []);
  return useSyncExternalStore(subscribe, () => scopedGetItem(userId, KEY), () => null);
}
