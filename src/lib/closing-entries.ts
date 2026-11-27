/**
 * 決算日付けの仕訳のうち、決算整理の仕訳かどうかと、その種類（純粋関数）。
 *
 * 決算整理の仕訳は、決算処理の画面の「仕訳追加」（source='closing'）だけでなく、
 * 減価償却・貸倒引当金・消費税等・法人税等の画面からも作られる（摘要で見分ける）。
 * 決算日付けでも、通帳の取込などのふだんの取引は含めない。
 */

const CLOSING_DESCRIPTION = /決算|減価償却|貸倒引当金|消費税等の計上|法人税等の計上|棚卸|前払|未払費用|未収|前受|引当金/;

export function isClosingEntry(source: string | null | undefined, description: string | null | undefined): boolean {
  if (source === "closing") return true;
  return CLOSING_DESCRIPTION.test(description ?? "");
}

/**
 * 一覧の「種別」。
 * 決算処理の画面の「仕訳追加」では利用者が種別を選ぶので、それを仕訳に残し（metadata.closing_kind）、あればそれを使う。
 * 摘要に「棚卸」などの言葉が無いと、選んだのに「その他」と出てしまうため。
 * 残していない仕訳（以前の仕訳や、ほかの画面で作った仕訳）は、これまでどおり摘要から決める。
 */
export function closingKindOf(description: string | null | undefined, storedKind?: string | null): string {
  const stored = storedKind?.trim();
  if (stored) return stored;
  const d = description ?? "";
  if (d.includes("消費税等")) return "消費税";
  if (d.includes("法人税等")) return "法人税等";
  if (d.includes("減価償却")) return "減価償却";
  if (d.includes("棚卸")) return "棚卸";
  if (d.includes("引当金")) return "引当金";
  if (d.includes("前払")) return "前払費用";
  if (d.includes("未払")) return "未払費用";
  if (d.includes("前受")) return "前受収益";
  return "その他";
}
