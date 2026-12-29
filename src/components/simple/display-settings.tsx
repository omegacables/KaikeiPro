"use client";

/** 設定の「画面の切り替え」。顧問先の人だけに出す */

import Link from "next/link";
import { useDisplayMode, type DisplayMode } from "@/lib/simple/display-mode";
import { textLink } from "@/components/simple/parts";
import { cn } from "@/lib/utils";

const CHOICES: { mode: DisplayMode; title: string; text: string }[] = [
  { mode: "pro", title: "プロ画面", text: "これまでの画面です。仕訳入力・帳簿・決算書など、全部の機能がメニューに並びます。経理に慣れている方向けです。" },
  { mode: "simple", title: "かんたん画面", text: "毎日すること・毎月することだけをメニューに出します。借方・貸方を知らなくても使えます。" },
];

export function DisplaySettings() {
  const { mode, setMode } = useDisplayMode();
  return (
    <div className="max-w-4xl space-y-6 text-ui-body text-foreground">
      <fieldset>
        <legend className="mb-4 text-ui-h2">使う画面を選んでください</legend>
        <div className="grid gap-4 md:grid-cols-2">
          {CHOICES.map((c) => (
            <label
              key={c.mode}
              className={cn(
                "flex cursor-pointer items-start gap-3 border bg-card p-4 has-focus-visible:outline-2 has-focus-visible:outline-primary sm:p-6",
                mode === c.mode ? "border-primary bg-primary/10" : "border-border hover:border-primary"
              )}
            >
              <input type="radio" name="display" checked={mode === c.mode} onChange={() => setMode(c.mode)} className="sr-only" />
              <span aria-hidden className={cn("mt-1 flex size-5 shrink-0 items-center justify-center rounded-full border", mode === c.mode ? "border-primary" : "border-muted-foreground")}>
                {mode === c.mode && <span className="size-3 rounded-full bg-primary" />}
              </span>
              <span>
                <span className="block font-medium">{c.title}</span>
                <span className="mt-1 block [word-break:auto-phrase]">{c.text}</span>
              </span>
            </label>
          ))}
        </div>
      </fieldset>
      <p className="[word-break:auto-phrase]">
        押すとすぐに切り替わります。入力したデータは変わりません。選んだ画面はこのパソコン（ブラウザ）に覚えるので、別のパソコンやスマホではもう一度選んでください。
      </p>
      <Link href="/dashboard" className={textLink}>
        {mode === "simple" ? "ホームを開く" : "ダッシュボードを開く"}
      </Link>
    </div>
  );
}
