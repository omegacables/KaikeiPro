import { createCipheriv, createDecipheriv, hkdfSync, randomBytes } from "node:crypto";

/**
 * 銀行のトークンを暗号にする（AES-256-GCM）。
 * 鍵は、サーバーの環境変数にしかない銀行のクライアントシークレットから作る。データベースだけが漏れても読めない。
 * シークレットを替えたら読めなくなるので、つなぎ直す（銀行側でも古いトークンは使えなくなる）。
 * context: どの会社のものか。別の会社の行に写しても開かない
 */
const keyOf = (secret: string) => Buffer.from(hkdfSync("sha256", secret, "raqto-kaikei", "bank-token-v1", 32));

export function seal(plain: string, secret: string, context: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", keyOf(secret), iv);
  c.setAAD(Buffer.from(context));
  const body = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return ["v1", iv.toString("base64url"), c.getAuthTag().toString("base64url"), body.toString("base64url")].join(".");
}

/** 開けないとき（鍵が替わった・中身が壊れている）は null */
export function unseal(sealed: string, secret: string, context: string): string | null {
  const [v, iv, tag, body] = sealed.split(".");
  if (v !== "v1" || !iv || !tag || body === undefined) return null;
  try {
    const d = createDecipheriv("aes-256-gcm", keyOf(secret), Buffer.from(iv, "base64url"));
    d.setAAD(Buffer.from(context));
    d.setAuthTag(Buffer.from(tag, "base64url"));
    return Buffer.concat([d.update(Buffer.from(body, "base64url")), d.final()]).toString("utf8");
  } catch {
    return null;
  }
}
