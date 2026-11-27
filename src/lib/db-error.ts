/**
 * データベースのエラーを、画面に出せる日本語のエラーにする。
 *
 * 閲覧専用のアカウントが書き込もうとすると、データベースの「行ごとの権限（RLS）」が止め、
 * 英語の "new row violates row-level security policy ..." が返る。そのまま出すと
 * 経理を知らない人には何が起きたか分からないので、意味の分かる言葉に言い換える。
 */
export function dbError(error: { message: string; code?: string | null }): Error {
  if (error.code === "42501" || /row-level security|permission denied/i.test(error.message)) {
    return new Error("この操作をする権限がありません（閲覧専用のアカウントでは、入力・変更・削除はできません）");
  }
  return new Error(error.message);
}
