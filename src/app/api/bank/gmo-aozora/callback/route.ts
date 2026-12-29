import { cookies } from "next/headers";
import { NextResponse } from "next/server";
import { assertClientWriter } from "@/lib/authz";
import { gmoAllowed, gmoConfig, gmoExchangeCode } from "@/lib/bank-api/gmo-aozora";
import { GMO_STATE_COOKIE } from "@/lib/bank-api/lines";
import { saveConnection } from "@/lib/bank-api/service";

/** 銀行の許可の画面から戻ってくる所 */
export async function GET(request: Request) {
  const { searchParams, origin } = new URL(request.url);
  let saved: { state: string; clientId: string; userId: string; start: string } | null = null;
  try {
    saved = JSON.parse((await cookies()).get(GMO_STATE_COOKIE)?.value ?? "null");
  } catch {
    saved = null;
  }
  const back = (code: string) => {
    const res = NextResponse.redirect(saved ? `${origin}/clients/${saved.clientId}/documents?tab=statements&bank=${code}` : `${origin}/dashboard`);
    res.cookies.set(GMO_STATE_COOKIE, "", { maxAge: 0, path: "/api/bank/gmo-aozora" });
    return res;
  };

  if (!saved || searchParams.get("state") !== saved.state) return back("expired");
  if (searchParams.get("error")) return back(searchParams.get("error") === "access_denied" ? "denied" : "failed");
  const code = searchParams.get("code");
  if (!code) return back("failed");
  const cfg = gmoConfig();
  if (!cfg || !gmoAllowed(saved.clientId)) return back("unavailable");
  try {
    // 始めた人と同じ人が、いまもこの会社に書き込めること
    if ((await assertClientWriter(saved.clientId)) !== saved.userId) return back("forbidden");
  } catch {
    return back("forbidden");
  }
  try {
    await saveConnection(cfg, saved.clientId, saved.userId, await gmoExchangeCode(cfg, code), saved.start);
  } catch (e) {
    console.error("[gmo-aozora] callback:", e instanceof Error ? e.message : e);
    return back("failed");
  }
  return back("connected");
}
