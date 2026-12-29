"use client";

/**
 * 顧問先の人の画面を「プロ画面」（これまでの画面・標準）と「かんたん画面」で切り替える。
 * 選んだ画面は、ログインしている人ごとにブラウザに覚える（データベースには書かない）。
 * 税理士事務所の人・管理者には効かない（いつもこれまでの画面）。
 */

import { useCallback, useSyncExternalStore } from "react";
import { useAuth } from "@/components/providers/auth-provider";
import { scopedGetItem, scopedSetItem } from "@/lib/scoped-storage";

export type DisplayMode = "pro" | "simple";

const MODE_KEY = "display_mode";
const PINS_KEY = "simple_pins";
/** この端末で最後に使った画面。ログインした人が分かるまでの間に、別の画面を一瞬見せないため */
const HINT_KEY = "raqto_display_hint";
const EVENT = "raqto:display-mode";

function subscribe(onChange: () => void) {
  window.addEventListener(EVENT, onChange);
  window.addEventListener("storage", onChange);
  return () => {
    window.removeEventListener(EVENT, onChange);
    window.removeEventListener("storage", onChange);
  };
}

export function useDisplayMode() {
  const { user, loading } = useAuth();
  const userId = user?.id ?? null;
  const isClient = user?.role === "client";
  const saved = useSyncExternalStore(subscribe, () => (userId ? scopedGetItem(userId, MODE_KEY) : null), () => null);
  const hint = useSyncExternalStore(subscribe, () => localStorage.getItem(HINT_KEY), () => null);
  const mode: DisplayMode = isClient && saved === "simple" ? "simple" : "pro";

  const setMode = useCallback(
    (next: DisplayMode) => {
      if (!userId) return;
      scopedSetItem(userId, MODE_KEY, next);
      window.dispatchEvent(new Event(EVENT));
    },
    [userId]
  );

  return {
    mode,
    simple: mode === "simple",
    /** まだ誰か分からないが、この端末では前回かんたん画面だった（読み込み中の枠を出す） */
    pending: loading && !user && hint === "simple",
    /** 切り替えられる人か（顧問先の人だけ） */
    canSwitch: isClient,
    setMode,
  };
}

/** この端末で使っている画面を覚える（左のメニューから呼ぶ） */
export function rememberDisplayHint(simple: boolean) {
  if (simple) localStorage.setItem(HINT_KEY, "simple");
  else localStorage.removeItem(HINT_KEY);
}

/** 「よく使う」に入れたメニュー。何もしていなければ「お金の記録」だけ */
const DEFAULT_PINS = '["record"]';

export function usePinnedMenus(userId: string | null) {
  const raw = useSyncExternalStore(subscribe, () => (userId ? scopedGetItem(userId, PINS_KEY) : null) ?? DEFAULT_PINS, () => DEFAULT_PINS);
  let pins: string[] = [];
  try {
    const parsed: unknown = JSON.parse(raw);
    if (Array.isArray(parsed)) pins = parsed.filter((k): k is string => typeof k === "string");
  } catch {
    // 壊れていたら空として扱う
  }
  const toggle = (key: string) => {
    if (!userId) return;
    scopedSetItem(userId, PINS_KEY, JSON.stringify(pins.includes(key) ? pins.filter((k) => k !== key) : [...pins, key]));
    window.dispatchEvent(new Event(EVENT));
  };
  return { pins, toggle };
}
