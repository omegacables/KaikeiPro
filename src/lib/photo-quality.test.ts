import { describe, it, expect } from "vitest";
import { measurePhoto, measurePixels, photoProblem } from "./photo-quality";
import sharp from "sharp";

/** 白い紙に黒い線を並べた、文字の代わりの見本 */
async function sample(opts: { blur?: number; ink?: number } = {}) {
  const w = 600;
  const h = 400;
  const px = Buffer.alloc(w * h, 235);
  for (let y = 40; y < h - 40; y++) for (let x = 40; x < w - 40; x++) if (y % 30 < 14 && x % 12 < 4) px[y * w + x] = opts.ink ?? 20;
  let img = sharp(px, { raw: { width: w, height: h, channels: 1 } });
  if (opts.blur) img = sharp(await img.png().toBuffer()).blur(opts.blur);
  return img.png().toBuffer();
}

describe("写真の写り具合", () => {
  it("くっきりした写真は問題なし", async () => {
    expect(photoProblem(await measurePhoto(await sample()))).toBeNull();
  });
  it("ぼやけた写真・色あせた写真は見つける", async () => {
    // 大きな見出しだけの写真でも、輪郭がにじんでいれば見つかる
    expect(photoProblem({ sharpness: 0.2, contrast: 140 })).toBe("ぼやけ");
    expect(photoProblem(await measurePhoto(await sample({ ink: 200 })))).toBe("くすみ・色あせ");
    const sharpOne = await measurePhoto(await sample());
    const blurred = await measurePhoto(await sample({ blur: 4 }));
    expect(blurred!.contrast < sharpOne!.contrast || blurred!.sharpness < sharpOne!.sharpness).toBe(true);
    expect(photoProblem(blurred)).not.toBeNull();
  });
  it("写真の一部だけを計れる", async () => {
    expect(await measurePhoto(await sample(), [100, 100, 900, 900])).not.toBeNull();
  });
  it("壊れた画像・小さすぎる画像は計らず、止めない", async () => {
    expect(await measurePhoto(Buffer.from("x"))).toBeNull();
    expect(measurePixels(new Uint8Array(100), 10, 10)).toBeNull();
    expect(photoProblem(null)).toBeNull();
  });
});
