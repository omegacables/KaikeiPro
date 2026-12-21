/**
 * サーバーの処理の結果。本番では、サーバーで投げたエラーの文が英語の決まり文句に置き換わって画面に出るため、
 * 日本語の理由を見せたい処理は、投げずにこの形で返す。
 */
export type ActionResult<T> = { ok: true; data: T } | { ok: false; error: string };

export async function toResult<T>(fn: () => Promise<T>): Promise<ActionResult<T>> {
  try {
    return { ok: true, data: await fn() };
  } catch (e) {
    console.error("[action]", e);
    return { ok: false, error: e instanceof Error ? e.message : "処理に失敗しました" };
  }
}

/** 画面側: 失敗なら理由を投げる */
export function unwrap<T>(r: ActionResult<T>): T {
  if (!r.ok) throw new Error(r.error);
  return r.data;
}
