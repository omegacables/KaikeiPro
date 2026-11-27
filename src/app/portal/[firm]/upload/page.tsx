"use client";

/**
 * 顧問先ポータルの「アップロード」。
 * 事務所の画面（仕訳入力・証憑管理）と同じ「AIで取り込む」の箱を使う。
 * レシート・請求書・通帳の写しなどを何でもまとめて入れれば、AIが種類を見分けて読み取り、
 * 迷った点（支払方法・人数など、事実だけ）は右の要確認ボックスで聞く。
 * 顧問先の画面なので、表（CSV・Excel）は受け付けず、通帳・カード明細は行を読み取って保存するだけにする
 * （仕訳は担当の事務所が確かめて作る）。
 */

import Link from "next/link";
import { useParams } from "next/navigation";
import { History } from "lucide-react";
import { useAuth } from "@/components/providers/auth-provider";
import { AiInbox } from "@/components/ai-inbox/ai-inbox";

export default function UploadPage() {
  const { user } = useAuth();
  const params = useParams();
  const firm = params.firm as string;

  if (!user?.clientId) {
    return <p className="text-sm text-muted-foreground text-center mt-8">ログインしてからアップロードしてください</p>;
  }

  return (
    <>
      <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-lg font-bold text-foreground">領収書・書類をアップロード</h2>
        <Link href={`/portal/${firm}/receipts`} className="inline-flex items-center gap-1 text-sm font-bold text-primary hover:underline">
          <History className="size-4" />
          履歴を見る
        </Link>
      </div>
      <AiInbox clientId={user.clientId} canWrite portal />
    </>
  );
}
