"use client";

/** かんたん画面の「今月の収支」。ダッシュボードの収支と同じものを、この会社だけで出す */

import { useParams } from "next/navigation";
import { IncomeSummary } from "@/components/dashboard/income-summary";
import { SimplePage } from "@/components/simple/parts";

export default function IncomePage() {
  const { id } = useParams<{ id: string }>();
  return (
    <SimplePage title="今月の収支" lead="入ったお金と使ったお金の合計です。棒グラフの月を押すと、その月の数字に変わります。">
      <IncomeSummary clientId={id} clients={[]} onSelectClient={() => {}} reviewHref={`/clients/${id}/check`} />
    </SimplePage>
  );
}
