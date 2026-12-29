import { createHash, timingSafeEqual } from "node:crypto";
import { NextResponse } from "next/server";
import { gmoConfig } from "@/lib/bank-api/gmo-aozora";
import { syncAllConnections } from "@/lib/bank-api/service";

export const maxDuration = 300;

const digest = (s: string) => createHash("sha256").update(s).digest();

/** 毎朝6時台（日本時間）に銀行の明細を取り込む。時刻は vercel.json。Vercel が Authorization に CRON_SECRET を付けて呼ぶ */
export async function GET(request: Request) {
  const secret = process.env.CRON_SECRET;
  if (!secret || !timingSafeEqual(digest(request.headers.get("authorization") ?? ""), digest(`Bearer ${secret}`))) {
    return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
  }
  if (!gmoConfig()) return NextResponse.json({ skipped: true });
  return NextResponse.json(await syncAllConnections());
}
