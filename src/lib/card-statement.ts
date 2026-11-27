import { gridFromText } from "@/lib/payroll-file";

export type CardStatementRow = { date: string; description: string; amount: number };

/** 「2026/3/2」「2026年3月2日」「２０２６－０３－０２」などを 2026-03-02 にそろえる。日付でなければ null */
function toIsoDate(raw: string): string | null {
  const m = raw.normalize("NFKC").trim().match(/^(\d{4})\s*[-/.年]\s*(\d{1,2})\s*[-/.月]\s*(\d{1,2})\s*日?$/);
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const dt = new Date(Date.UTC(y, mo - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
  return `${y}-${String(mo).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** 「11,000」「¥3,300」「５５００円」を数にする。数でなければ null */
function toAmount(raw: string): number | null {
  const s = raw.normalize("NFKC").replace(/[,\s¥円]/g, "");
  if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
  return Number(s);
}

/**
 * カード明細（利用日・利用店舗・利用金額）を読む。
 * テキストのCSVのほか、Numbers・Excel から表をコピーした形（タブ区切り）も読む。
 * 見出しの行など、1列目が日付でない行は飛ばす。
 */
export function parseCardStatement(text: string): CardStatementRow[] {
  const rows: CardStatementRow[] = [];
  for (const cols of gridFromText(text.trim())) {
    if (cols.length < 3) continue;
    const date = toIsoDate(cols[0] ?? "");
    const description = (cols[1] ?? "").trim();
    const amount = toAmount(cols[2] ?? "");
    if (date && description && amount !== null) rows.push({ date, description, amount });
  }
  return rows;
}
