import { describe, it, expect } from "vitest";
import { formNavDir, formNavTarget } from "./form-nav";

const key = (k: string, mods: Partial<{ shiftKey: boolean; altKey: boolean; ctrlKey: boolean; metaKey: boolean }> = {}) => ({
  key: k,
  shiftKey: false,
  altKey: false,
  ctrlKey: false,
  metaKey: false,
  ...mods,
});
const caret = (start: number, end: number, length: number) => ({ start, end, length });

describe("formNavDir（どちらの欄へ移るか）", () => {
  it("Enter は次の欄、Shift+Enter は前の欄（文字カーソルの位置に関係なく）", () => {
    expect(formNavDir(key("Enter"), caret(1, 1, 3))).toBe(1);
    expect(formNavDir(key("Enter", { shiftKey: true }), caret(1, 1, 3))).toBe(-1);
  });

  it("文字の欄の → ← は、文字カーソルが端に来てから移る", () => {
    expect(formNavDir(key("ArrowRight"), caret(3, 3, 3))).toBe(1);
    expect(formNavDir(key("ArrowRight"), caret(1, 1, 3))).toBe(0);
    expect(formNavDir(key("ArrowLeft"), caret(0, 0, 3))).toBe(-1);
    expect(formNavDir(key("ArrowLeft"), caret(2, 2, 3))).toBe(0);
  });

  it("範囲を選んでいる間は移らない（まず選択を解く）", () => {
    expect(formNavDir(key("ArrowRight"), caret(0, 3, 3))).toBe(0);
    expect(formNavDir(key("ArrowLeft"), caret(0, 3, 3))).toBe(0);
  });

  it("選択欄や位置を取れない欄（email など）は → ← でそのまま移る", () => {
    expect(formNavDir(key("ArrowRight"), null)).toBe(1);
    expect(formNavDir(key("ArrowLeft"), null)).toBe(-1);
  });

  it("↑ ↓・修飾キー付き・Shift+矢印は触らない", () => {
    expect(formNavDir(key("ArrowUp"), null)).toBe(0);
    expect(formNavDir(key("ArrowDown"), null)).toBe(0);
    expect(formNavDir(key("Enter", { metaKey: true }), null)).toBe(0);
    expect(formNavDir(key("ArrowRight", { altKey: true }), caret(3, 3, 3))).toBe(0);
    expect(formNavDir(key("ArrowRight", { shiftKey: true }), caret(3, 3, 3))).toBe(0);
  });
});

describe("formNavTarget（移る先）", () => {
  it("途中の欄は隣の欄へ", () => {
    expect(formNavTarget(0, 1, 3)).toBe(1);
    expect(formNavTarget(2, -1, 3)).toBe(1);
  });

  it("最後の欄の先は保存ボタン、最初の欄の前は無し", () => {
    expect(formNavTarget(2, 1, 3)).toBe("submit");
    expect(formNavTarget(0, -1, 3)).toBeNull();
  });
});
