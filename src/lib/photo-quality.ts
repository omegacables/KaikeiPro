/**
 * 写真の写り具合（ぼやけ・色あせ）を、画像そのものから計る。
 *
 * AIに「ぼやけていますか」と聞いても、前後から推測して読めてしまうと「はっきり読める」と答える。
 * 読みまちがいが起きるのはそういう写真なので、文字の輪郭の鋭さを計算で確かめ、人に回すかを決める。
 *
 * 目安（2026-12-21 に、架空のレシートの写真で計った値）:
 *   はっきりした写真 0.8〜1.2 ／ 少しぼやけているが楽に読める 0.4〜0.7 ／ 目をこらさないと読めない 0.25 以下
 *   色あせ・くすみは、いちばん明るい所と暗い所の差（はっきりした写真 140〜245・色あせ 43）
 */

export const MIN_SHARPNESS = 0.3;
export const MIN_CONTRAST = 60;

export type PhotoQuality = { sharpness: number; contrast: number };

const quantile = (sorted: Float32Array, p: number) => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))];

/** 白黒の画素から、輪郭の鋭さ（明暗の差に対する、いちばん急な変わり目の大きさ）と明暗の差を求める */
export function measurePixels(px: Uint8Array, width: number, height: number): PhotoQuality | null {
  if (width < 20 || height < 20) return null;
  const n = (width - 2) * (height - 2);
  const edges = new Float32Array(n);
  const values = new Float32Array(n);
  let k = 0;
  for (let y = 1; y < height - 1; y++) {
    for (let x = 1; x < width - 1; x++) {
      const i = y * width + x;
      edges[k] = Math.hypot(px[i + 1] - px[i - 1], px[i + width] - px[i - width]);
      values[k++] = px[i];
    }
  }
  edges.sort();
  values.sort();
  const contrast = quantile(values, 0.99) - quantile(values, 0.005);
  if (contrast <= 0) return { sharpness: 0, contrast: 0 };
  return { sharpness: quantile(edges, 0.995) / contrast, contrast };
}

/** 人に確かめてもらうほど写りが悪いか。理由を返す（問題なければ null） */
export function photoProblem(q: PhotoQuality | null): "ぼやけ" | "くすみ・色あせ" | null {
  if (!q) return null;
  if (q.contrast < MIN_CONTRAST) return "くすみ・色あせ";
  if (q.sharpness < MIN_SHARPNESS) return "ぼやけ";
  return null;
}

/**
 * 写真の中の1枚分（box: [上, 左, 下, 右]、全体を0〜1000とした値）の写り具合を計る。計れなければ null（止めない）。
 */
export async function measurePhoto(image: ArrayBuffer | Uint8Array, box?: [number, number, number, number]): Promise<PhotoQuality | null> {
  try {
    const sharp = (await import("sharp")).default;
    const buf = Buffer.from(image as ArrayBuffer);
    const meta = await sharp(buf).metadata();
    const w = meta.width ?? 0;
    const h = meta.height ?? 0;
    if (!w || !h) return null;
    let img = sharp(buf);
    // 向きの情報が付いた写真は、AIの見た向きと画素の向きが違うことがあるので、全体で計る
    if (box && (meta.orientation ?? 1) === 1) {
      const [t, l, b, r] = box;
      const left = Math.floor((l * w) / 1000);
      const top = Math.floor((t * h) / 1000);
      img = img.extract({
        left,
        top,
        width: Math.max(1, Math.min(w - left, Math.ceil(((r - l) * w) / 1000))),
        height: Math.max(1, Math.min(h - top, Math.ceil(((b - t) * h) / 1000))),
      });
    }
    const { data, info } = await img.greyscale().resize({ width: 600, withoutEnlargement: true }).raw().toBuffer({ resolveWithObject: true });
    // 透過のある画像でも、1画素1つの値にそろえる
    const px = info.channels === 1 ? data : Buffer.from(data.filter((_, i) => i % info.channels === 0));
    return measurePixels(px, info.width, info.height);
  } catch (e) {
    console.error("[photo-quality] 写り具合を計れませんでした:", e instanceof Error ? e.message : e);
    return null;
  }
}
