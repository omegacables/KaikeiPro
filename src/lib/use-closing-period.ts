"use client";

/**
 * 決算の画面で選んでいる期（期首日のキー）。
 * 最初は、決算処理の画面と同じ決め方（期末が過ぎたのにまだ締めていない年度）で開く。
 * そういう年度が無ければ undefined のままにして、各画面はこれまでどおり今の期を開く。
 * 前期・翌期のボタンなどで選んだ期は、それより優先する（年度を切り替えられるように）。
 *
 * 決め方の読み込みが済むまで ready=false。済む前に読み込むと、今の期を一瞬出してから前期に切り替わり、
 * 同じ帳票を2回読み込んでしまうため、画面は ready になってから読み込む。
 */

import { useEffect, useState } from "react";
import { getDefaultClosingPeriodKey } from "@/actions/closing";

export function useClosingPeriodKey(clientId: string): {
  periodKey: string | undefined;
  setPeriodKey: (key: string | undefined) => void;
  ready: boolean;
} {
  const [chosen, setChosen] = useState<string | undefined>(undefined);
  const [initial, setInitial] = useState<{ key: string | undefined } | null>(null);
  useEffect(() => {
    let alive = true;
    getDefaultClosingPeriodKey(clientId)
      .then((key) => alive && setInitial({ key: key ?? undefined }))
      // 決め方が読めなくても画面は使えるように、今の期で開く
      .catch(() => alive && setInitial({ key: undefined }));
    return () => {
      alive = false;
    };
  }, [clientId]);
  return { periodKey: chosen ?? initial?.key, setPeriodKey: setChosen, ready: initial !== null };
}
