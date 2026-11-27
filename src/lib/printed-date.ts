/**
 * 書類に印字された日付（書いてあるとおりの文字）を、西暦の YYYY-MM-DD に直す。
 *
 * 通帳やレシートには「26-03-02」「08.03.02」のように年を2桁だけで書くものが多い。
 * 2桁の年は、西暦の下2桁（2026年）とも、和暦（平成26年＝2014年、令和8年＝2026年）とも読めるため、
 * AIに任せると「26」を平成26年（2014年）と取り違えることがある（株式会社テストの通帳PDFで起きた）。
 * そこで AI には印字どおりの文字も返してもらい、年はここで決める:
 *   - 4桁の年・元号つき（令和8年／R8 など）は、書いてあるとおりに読む
 *   - 2桁の年だけのときは「西暦の下2桁」「令和」「平成」の読み方のうち、
 *     書類を読み込んだ日にいちばん近い年にする（ただし読み込んだ日より先の日付は選ばない）
 */

const ERAS: Record<string, number> = {
  令和: 2018,
  R: 2018,
  平成: 1988,
  H: 1988,
  昭和: 1925,
  S: 1925,
};

function iso(y: number, m: number, d: number): string | null {
  if (m < 1 || m > 12 || d < 1 || d > 31) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCMonth() !== m - 1) return null; // 2月30日などは無い日
  return `${y}-${String(m).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
}

/** 印字された日付の文字を YYYY-MM-DD にする。読めなければ null。reference は読み込んだ日（YYYY-MM-DD） */
export function parsePrintedDate(text: string | null | undefined, reference: string): string | null {
  if (!text) return null;
  const s = text
    .normalize("NFKC")
    .replace(/\s+/g, "")
    .replace(/元年/g, "1年");

  // 元号つき: 令和8年3月2日・R8.3.2・R08/03/02・H26-3-2
  const era = s.match(/(令和|平成|昭和|R|H|S)(\d{1,2})[年./\-](\d{1,2})[月./\-](\d{1,2})/i);
  if (era) {
    const base = ERAS[era[1].length === 1 ? era[1].toUpperCase() : era[1]];
    return iso(base + Number(era[2]), Number(era[3]), Number(era[4]));
  }

  // 4桁の年: 2026/3/2・2026-03-02・2026年3月2日・20260302
  const full = s.match(/(\d{4})[年./\-]?(\d{1,2})[月./\-]?(\d{1,2})/);
  if (full && Number(full[1]) >= 1900) return iso(Number(full[1]), Number(full[2]), Number(full[3]));

  // 2桁の年: 26-03-02・26/3/2・26.3.2
  const short = s.match(/^(\d{2})[./\-年](\d{1,2})[./\-月](\d{1,2})/);
  if (short) {
    const yy = Number(short[1]);
    const m = Number(short[2]);
    const d = Number(short[3]);
    const refTime = Date.parse(reference);
    const soon = refTime + 31 * 86_400_000; // 読み込んだ日の少し先（引落予定日など）までは認める
    const candidates = [2000 + yy, 2018 + yy, 1988 + yy]
      .map((y) => iso(y, m, d))
      .filter((v): v is string => v !== null && Date.parse(v) <= soon);
    if (candidates.length === 0) return null;
    return candidates.sort((a, b) => Math.abs(Date.parse(a) - refTime) - Math.abs(Date.parse(b) - refTime))[0];
  }
  return null;
}

/**
 * AI が返した日付（YYYY-MM-DD）と印字どおりの文字から、使う日付を決める。
 * 印字どおりの文字が読めればそちらを優先し、読めなければ AI の日付をそのまま使う。
 */
export function resolvePrintedDate(
  aiDate: unknown,
  printed: unknown,
  reference: string
): string | null {
  const fromText = parsePrintedDate(typeof printed === "string" ? printed : null, reference);
  if (fromText) return fromText;
  return typeof aiDate === "string" && /^\d{4}-\d{2}-\d{2}$/.test(aiDate) ? aiDate : null;
}
