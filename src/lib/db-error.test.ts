import { describe, it, expect } from "vitest";
import { dbError } from "./db-error";

describe("dbError", () => {
  it("RLS で止められたエラーは日本語の権限エラーにする", () => {
    expect(dbError({ message: 'new row violates row-level security policy for table "journal_entries"', code: "42501" }).message).toMatch(/権限がありません/);
    expect(dbError({ message: "permission denied for table journal_lines" }).message).toMatch(/閲覧専用/);
  });
  it("それ以外のエラーはそのまま", () => {
    expect(dbError({ message: "duplicate key", code: "23505" }).message).toBe("duplicate key");
  });
});
