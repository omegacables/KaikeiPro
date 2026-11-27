/**
 * AIの取込箱を、仕訳入力の画面の外（証憑管理）に置いたときの受け渡し。
 *
 * 通帳・カード明細・仕訳の表は、仕訳入力の画面の「仕訳の候補の表」で確かめて登録する。
 * 証憑管理の箱に入れたときは、読み取った表や候補をこのブラウザのタブの中に預け、
 * 仕訳入力の画面を開いたときに受け取って候補の表に出す（ファイルを入れ直さなくてよいように）。
 * 預け先は sessionStorage（このタブの中だけ・閉じれば消える）。使えないときは何もしない。
 */

import type { InboxTable } from "@/components/ai-inbox/ai-inbox";
import type { StatementSuggestion } from "@/actions/ai-inbox";

export type InboxHandoff =
  | { type: "table"; kind: "journal" | "bank" | "card"; fileName: string; table: InboxTable }
  | {
      type: "statement";
      fileName: string;
      result: { suggestions: StatementSuggestion[]; warnings: string[]; subtype: "bank" | "card" };
    };

const keyOf = (clientId: string) => `inbox-handoff:${clientId}`;

function read(clientId: string): InboxHandoff[] {
  try {
    const raw = window.sessionStorage.getItem(keyOf(clientId));
    const v = raw ? JSON.parse(raw) : [];
    return Array.isArray(v) ? (v as InboxHandoff[]) : [];
  } catch {
    return [];
  }
}

/** 預ける。預けられなかったら false（呼び出し側で「仕訳入力の箱に入れてください」と知らせる） */
export function pushInboxHandoff(clientId: string, item: InboxHandoff): boolean {
  try {
    window.sessionStorage.setItem(keyOf(clientId), JSON.stringify([...read(clientId), item]));
    return true;
  } catch {
    return false;
  }
}

/** 預かっているものを全部受け取る（受け取ったら消す） */
export function takeInboxHandoffs(clientId: string): InboxHandoff[] {
  const items = read(clientId);
  try {
    window.sessionStorage.removeItem(keyOf(clientId));
  } catch {
    // 消せなくても、受け取った分は使う
  }
  return items;
}
