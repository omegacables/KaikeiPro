import { randomBytes } from "node:crypto";
import { NextResponse } from "next/server";
import { assertClientWriter } from "@/lib/authz";
import { toJstDate } from "@/lib/fiscal";
import { gmoAllowed, gmoAuthorizeUrl, gmoConfig } from "@/lib/bank-api/gmo-aozora";
import { GMO_STATE_COOKIE, validStartDate } from "@/lib/bank-api/lines";

/** 銀行の許可の画面へ送る。戻り先は ../callback */
export async function GET(request: Request) {
  const { searchParams, origin } = new URL(request.url);
  const clientId = searchParams.get("client_id") ?? "";
  const start = searchParams.get("start") ?? "";
  if (!/^[0-9a-f-]{36}$/i.test(clientId)) return NextResponse.json({ error: "会社が指定されていません" }, { status: 400 });
  const back = (code: string) => NextResponse.redirect(`${origin}/clients/${clientId}/documents?tab=statements&bank=${code}`);

  let userId: string;
  try {
    userId = await assertClientWriter(clientId);
  } catch {
    return back("forbidden");
  }
  const cfg = gmoConfig();
  if (!cfg || !gmoAllowed(clientId)) return back("unavailable");
  if (!validStartDate(start, toJstDate(new Date().toISOString()))) return back("bad_date");

  const state = randomBytes(32).toString("base64url");
  const res = NextResponse.redirect(gmoAuthorizeUrl(cfg, state));
  // だれが・どの会社を・いつからつなごうとしたかを、戻ってくるまで10分だけ覚える
  res.cookies.set(GMO_STATE_COOKIE, JSON.stringify({ state, clientId, userId, start }), {
    httpOnly: true,
    secure: process.env.NODE_ENV === "production",
    sameSite: "lax",
    maxAge: 600,
    path: "/api/bank/gmo-aozora",
  });
  return res;
}
