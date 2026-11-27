/**
 * 設定画面などのふつうの入力フォームを、キーボードだけで渡り歩けるようにする。
 * 仕訳入力（handleBarKeyNav / useFieldNav）と同じ操作感にそろえている:
 *   Enter       … 次の欄へ。最後の欄からは保存ボタンへ（押すのは利用者。勝手に保存はしない）
 *   Shift+Enter … 前の欄へ
 *   → ←         … 選択欄（select）はそのまま隣へ。文字の欄は文字カーソルが端に来てから隣へ
 *   ↑ ↓         … 各欄の本来の動作（選択肢の切り替えなど）に任せる
 *
 * 欄ごとに番号を振る useFieldNav は欄の多いフォームだと配線が手間なので、こちらは
 * フォームを囲む要素に onKeyDown={handleFormNav} を1つ付け、保存ボタンに
 * data-form-submit を付けるだけで使える。欄は画面に出ている順（DOM の順）に自動で拾う。
 *
 * 次の場合は横取りしない:
 *   - 日本語入力の変換中（変換を確定する Enter と区別する）
 *   - 複数行の欄（textarea）での操作（Enter は改行に使う）
 *   - 欄の中の部品がすでに処理したキー（候補の選択など、preventDefault 済み）
 */
import type { KeyboardEvent } from "react";

/** 最後の欄で Enter を押したときに移る先（保存ボタン）に付ける目印 */
export const FORM_SUBMIT_ATTR = "data-form-submit";

/** 文字カーソルの位置。選択欄や、位置を取れない欄（email・number など）は null */
export type FieldCaret = { start: number; end: number; length: number } | null;

type KeyLike = Pick<KeyboardEvent, "key" | "shiftKey" | "altKey" | "ctrlKey" | "metaKey">;

/**
 * 押されたキーで、どちらの欄へ移るか（1: 次 / -1: 前 / 0: 移らない）。純粋関数。
 * Cmd・Ctrl・Alt 付きは行頭・単語単位の移動や保存の近道に使われるので触らない。
 */
export function formNavDir(e: KeyLike, caret: FieldCaret): -1 | 0 | 1 {
  if (e.altKey || e.ctrlKey || e.metaKey) return 0;
  if (e.key === "Enter") return e.shiftKey ? -1 : 1;
  // Shift+← → は文字の範囲選択に使う
  if (e.shiftKey) return 0;
  if (e.key !== "ArrowRight" && e.key !== "ArrowLeft") return 0;
  const dir = e.key === "ArrowRight" ? 1 : -1;
  // 位置を取れない欄は、文字カーソルの移動より欄の移動を優先する
  if (!caret) return dir;
  // 範囲を選んでいる間は、まず選択を解く（ブラウザ標準）。数字の途中を直す操作と両立させるため
  if (caret.start !== caret.end) return 0;
  if (dir === 1) return caret.end === caret.length ? 1 : 0;
  return caret.start === 0 ? -1 : 0;
}

/**
 * 移る先の欄の番号。最後の欄より先は保存ボタン（"submit"）、最初の欄より前は無し（null）。純粋関数。
 */
export function formNavTarget(index: number, dir: -1 | 1, count: number): number | "submit" | null {
  const next = index + dir;
  if (next >= 0 && next < count) return next;
  return dir === 1 && next >= count ? "submit" : null;
}

// チェックボックスやボタン類は Enter・Space に本来の意味があるので、渡り歩く対象にしない
const SKIP_INPUT_TYPES = new Set(["hidden", "checkbox", "radio", "file", "button", "submit", "reset", "image", "range", "color"]);

function isNavField(el: Element): el is HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement {
  if (el instanceof HTMLInputElement) {
    if (SKIP_INPUT_TYPES.has(el.type) || el.readOnly) return false;
  } else if (el instanceof HTMLTextAreaElement) {
    if (el.readOnly) return false;
  } else if (!(el instanceof HTMLSelectElement)) {
    return false;
  }
  // 条件付きで隠れている欄（offsetParent が null）は飛ばす
  return !el.disabled && (el as HTMLElement).offsetParent !== null;
}

function collectFields(container: HTMLElement) {
  return [...container.querySelectorAll("input, select, textarea")].filter(isNavField);
}

function caretOf(el: HTMLInputElement | HTMLSelectElement): FieldCaret {
  if (el instanceof HTMLSelectElement) return null;
  try {
    const { selectionStart: start, selectionEnd: end } = el;
    if (start === null || end === null) return null;
    return { start, end, length: el.value.length };
  } catch {
    // 一部のブラウザは email・number などで文字カーソルの位置を読むと例外を投げる
    return null;
  }
}

function focusField(el: HTMLElement) {
  el.focus();
  // 入った欄は全体を選んでおき、打ち込めばそのまま置き換わるようにする（仕訳入力と同じ）
  if (el instanceof HTMLInputElement) {
    try {
      el.select();
    } catch {
      /* 選択できない欄はフォーカスだけでよい */
    }
  }
}

/** フォームを囲む要素の onKeyDown に付ける */
export function handleFormNav(e: KeyboardEvent<HTMLElement>) {
  if (e.defaultPrevented) return;
  if (e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229) return;
  const container = e.currentTarget;
  const target = e.target as HTMLElement;

  // 保存ボタンの上での ← は最後の欄へ戻す（Enter・Space で押す動作はそのまま）
  if (target instanceof HTMLButtonElement) {
    if (e.key !== "ArrowLeft" || e.shiftKey || e.altKey || e.ctrlKey || e.metaKey) return;
    if (!target.hasAttribute(FORM_SUBMIT_ATTR)) return;
    const last = collectFields(container).at(-1);
    if (!last) return;
    e.preventDefault();
    focusField(last);
    return;
  }
  if (!(target instanceof HTMLInputElement || target instanceof HTMLSelectElement)) return;

  const fields = collectFields(container);
  const index = fields.indexOf(target);
  if (index < 0) return;
  const dir = formNavDir(e, caretOf(target));
  if (!dir) return;

  const to = formNavTarget(index, dir, fields.length);
  if (to === null) return;
  e.preventDefault();
  if (to === "submit") {
    // 押せない状態（必須の欄が空など）のボタンには移れないので、その欄にとどまる
    container.querySelector<HTMLButtonElement>(`[${FORM_SUBMIT_ATTR}]`)?.focus();
    return;
  }
  focusField(fields[to]);
}
