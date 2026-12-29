import { describe, it, expect } from "vitest";
import { classifyTable, findHeaderRow, inboxFileKind, reviewQuestionFor, splitTable, statementLinesToTable, chunk, friendlyActionError, INBOX_JOURNAL_BATCH } from "./inbox";

describe("inboxFileKind", () => {
  it("拡張子と種類で見分ける", () => {
    expect(inboxFileKind("a.csv")).toBe("table");
    expect(inboxFileKind("a.xlsx")).toBe("table");
    expect(inboxFileKind("通帳.PDF")).toBe("pdf");
    expect(inboxFileKind("IMG_0001.HEIC")).toBe("image");
    expect(inboxFileKind("photo", "image/jpeg")).toBe("image");
    expect(inboxFileKind("a.docx")).toBe("unsupported");
  });
});

describe("表の見出しと種類", () => {
  it("通帳CSVの先頭の口座情報の行を飛ばして見出しを見つける", () => {
    const grid = [
      ["口座番号", "1234567"],
      ["期間", "2026/04/01〜2026/04/30"],
      ["取引日", "お取引内容", "お支払金額", "お預り金額", "残高"],
      ["2026/04/01", "デンキ", "5000", "", "100000"],
      ["", "", "", "", ""],
    ];
    expect(findHeaderRow(grid)).toBe(2);
    const t = splitTable(grid);
    expect(t.header[0]).toBe("取引日");
    expect(t.rows).toHaveLength(1);
    expect(classifyTable(t.header)).toBe("bank");
  });
  it("仕訳・カード・給与の表を見分ける", () => {
    expect(classifyTable(["日付", "借方勘定科目", "借方金額", "貸方勘定科目", "貸方金額", "摘要"])).toBe("journal");
    expect(classifyTable(["ご利用日", "ご利用店名", "ご利用金額"])).toBe("card");
    expect(classifyTable(["氏名", "基本給", "総支給額"])).toBe("payroll");
    expect(classifyTable(["A", "B"])).toBe("unknown");
  });
});

describe("statementLinesToTable", () => {
  it("入金と出金の列に分ける", () => {
    const t = statementLinesToTable([
      { date: "2026-04-01", description: "振込 カ）エー", counterparty: "エー", amount: 50000, direction: "deposit", balanceAfter: 150000 },
      { date: "2026-04-02", description: "デンキ", counterparty: null, amount: -5000, direction: "withdrawal", balanceAfter: null },
    ]);
    expect(t.rows[0]).toEqual(["2026-04-01", "振込 カ）エー", "エー", "", "50000", "150000"]);
    expect(t.rows[1]).toEqual(["2026-04-02", "デンキ", "", "5000", "", ""]);
  });
  it("chunk で50件ずつに分ける", () => {
    expect(chunk([1, 2, 3, 4, 5], 2)).toEqual([[1, 2], [3, 4], [5]]);
  });
});

describe("reviewQuestionFor", () => {
  const base = { fileName: "r.jpg", perPersonLimit: 10_000, underLimitAccount: "会議費" };
  const journal = (over: Partial<NonNullable<Parameters<typeof reviewQuestionFor>[0]["journal"]>> = {}) => ({
    needsReview: false,
    description: "テスト",
    lines: [
      { accountName: "消耗品費", debit: 1000, credit: 0, entertainmentKind: null, attendees: null },
      { accountName: "現金", debit: 0, credit: 1000, entertainmentKind: null, attendees: null },
    ],
    ...over,
  });

  it("読み取れないものは撮り直しを頼む", () => {
    const q = reviewQuestionFor({ ...base, ocr: { legibility: "unreadable", confidence: 0.2 }, journal: null });
    expect(q?.reason).toBe("unreadable");
  });
  it("重複の可能性を先に聞く", () => {
    const q = reviewQuestionFor({ ...base, ocr: { amount_total: 1000, possible_duplicate: true, legibility: "partly_unclear" }, journal: journal() });
    expect(q?.reason).toBe("duplicate");
  });
  it("交際費の飲食で人数が無ければ人数と相手を聞く", () => {
    const q = reviewQuestionFor({
      ...base,
      ocr: { amount_total: 12000, vendor_name: "居酒屋A", confidence: 0.9 },
      journal: journal({
        lines: [
          { accountName: "接待交際費", debit: 12000, credit: 0, entertainmentKind: "dining", attendees: null },
          { accountName: "現金", debit: 0, credit: 12000, entertainmentKind: null, attendees: null },
        ],
      }),
    });
    expect(q?.reason).toBe("entertainment");
    expect(q?.question).toContain("10,000円");
    expect(q?.question).toContain("会議費");
  });
  it("源泉徴収税額の記載があり預り金が無ければ聞く", () => {
    const q = reviewQuestionFor({ ...base, ocr: { amount_total: 110000, withholding_tax: 10210, confidence: 0.9 }, journal: journal() });
    expect(q?.reason).toBe("withholding");
  });
  it("AIが迷った仕訳はAIの質問をそのまま使う", () => {
    const q = reviewQuestionFor({ ...base, ocr: { amount_total: 1000, confidence: 0.9 }, journal: journal({ needsReview: true, question: "私用ですか？" }) });
    expect(q).toMatchObject({ reason: "low_confidence", question: "私用ですか？" });
  });
  it("源泉徴収のある請求書（差引請求額＋源泉税＝借方合計）は、金額が合っているとみなし、科目も聞かない", () => {
    const p2 = journal({
      needsReview: true,
      description: "見本 花子 チラシ デザイン",
      lines: [
        { accountName: "広告宣伝費", debit: 100000, credit: 0, entertainmentKind: null, attendees: null },
        { accountName: "仮払消費税", debit: 10000, credit: 0, entertainmentKind: null, attendees: null },
        { accountName: "預り金（源泉所得税）", debit: 0, credit: 10210, entertainmentKind: null, attendees: null },
        { accountName: "未払金", debit: 0, credit: 99790, entertainmentKind: null, attendees: null },
      ],
    });
    const q = reviewQuestionFor({ ...base, ocr: { amount_total: 99790, withholding_tax: 10210, confidence: 0.9 }, journal: p2 });
    expect(q?.reason).toBe("low_confidence");
    expect(q?.question).not.toContain("科目で合って");
    expect(q?.question).toContain("何のための支払い");
  });
  it("金額が書類と合わない要確認は、科目でなく書類の合計を聞く", () => {
    const q = reviewQuestionFor({ ...base, ocr: { amount_total: 1200, confidence: 0.9 }, journal: journal({ needsReview: true }) });
    expect(q?.title).toBe("金額の確認");
    expect(q?.question).toContain("1,200円");
    expect(q?.question).toContain("1,000円");
  });
  it("源泉徴収の差し忘れは「差し引きますか」と判断を求めず、直すボタンだけ出す", () => {
    const q = reviewQuestionFor({ ...base, ocr: { amount_total: 110000, withholding_tax: 10210, confidence: 0.9 }, journal: journal() });
    expect(q?.question).not.toContain("しますか");
    expect(q?.options).toEqual(["差し引いて直してください"]);
  });
  it("見積書など仕訳の無い書類は知らせる", () => {
    const q = reviewQuestionFor({ ...base, ocr: { amount_total: 50000, document_type: "estimate", confidence: 0.9 }, journal: null });
    expect(q?.reason).toBe("unknown_document");
    expect(q?.question).toContain("見積書");
  });
  it("問題が無ければ聞かない", () => {
    expect(reviewQuestionFor({ ...base, ocr: { amount_total: 1000, confidence: 0.95, legibility: "clear" }, journal: journal() })).toBeNull();
  });
  it("明細を待っている書類は、読めていれば何も聞かない。読みにくければ聞く", () => {
    const ocr = { date: "2026-10-01", amount_total: 1000, confidence: 0.95, legibility: "clear" as const, document_type: "receipt", payment_wait: true };
    expect(reviewQuestionFor({ ...base, ocr, journal: null })).toBeNull();
    expect(reviewQuestionFor({ ...base, ocr: { ...ocr, handwritten: true }, journal: null })?.title).toBe("手書きの確認");
  });
});

describe("friendlyActionError", () => {
  it("時間切れ・通信切れの英語の決まり文句を、次にすることが分かる文に直す", () => {
    const msg = friendlyActionError(new Error("An unexpected response was received from the server."));
    expect(msg).toContain("同じファイルをもう一度入れてください");
    expect(msg).not.toMatch(/unexpected/i);
    expect(friendlyActionError(new TypeError("Failed to fetch"))).toContain("続きから仕訳を作ります");
  });
  it("理由の分かっている失敗は、そのまま出す", () => {
    expect(friendlyActionError(new Error("ファイルが10MBを超えています"))).toBe("ファイルが10MBを超えています");
  });
  it("理由が無いときは決まった文を出す", () => {
    expect(friendlyActionError(null)).toBe("処理に失敗しました");
    expect(friendlyActionError(new Error(""), "読み取りに失敗しました")).toBe("読み取りに失敗しました");
  });
});

describe("INBOX_JOURNAL_BATCH", () => {
  it("20件のレシートは、3件ずつ7回に分けて仕訳を作る（1回の処理を短くする）", () => {
    const ids = Array.from({ length: 20 }, (_, i) => `r${i + 1}`);
    const parts = chunk(ids, INBOX_JOURNAL_BATCH);
    expect(parts).toHaveLength(7);
    expect(parts.every((p) => p.length <= 3)).toBe(true);
    expect(parts.flat()).toEqual(ids);
  });
});

describe("自動処理で要確認にしたときの質問", () => {
  const base = { fileName: "a.jpg", perPersonLimit: 10000, underLimitAccount: "会議費" };
  const ocr = { date: "2026-12-01", vendor_name: "文具店", amount_total: 1280, confidence: 0.95, legibility: "clear" as const };
  const journal = (reasons: string[], needsReview = true) => ({
    needsReview, reasons, description: "文具", question: null,
    lines: [{ accountName: "消耗品費", debit: 1280, credit: 0, entertainmentKind: null, attendees: null }, { accountName: "現金", debit: 0, credit: 1280, entertainmentKind: null, attendees: null }],
  });
  it("自動で確認済にしたものは聞かない", () => {
    expect(reviewQuestionFor({ ...base, ocr, journal: journal([], false) })).toBeNull();
  });
  it("手書き・日付が読めないものは、その内容を聞く", () => {
    expect(reviewQuestionFor({ ...base, ocr: { ...ocr, handwritten: true }, journal: journal(["handwritten"]) })?.title).toBe("手書きの確認");
    expect(reviewQuestionFor({ ...base, ocr: { ...ocr, date: undefined }, journal: journal(["missing"]) })?.title).toBe("日付の確認");
  });
  it("写真の枚数は1件目で1回だけ聞く", () => {
    const count = { seen: 5, read: 4 };
    const first = reviewQuestionFor({ ...base, ocr: { ...ocr, count_check: count, photo_index: 1 }, journal: journal(["count"]) });
    expect(first?.title).toBe("写真の枚数の確認");
    expect(first?.question).toContain("5枚");
    expect(reviewQuestionFor({ ...base, ocr: { ...ocr, count_check: count, photo_index: 2 }, journal: journal(["count"]) })).toBeNull();
    expect(reviewQuestionFor({ ...base, ocr: { ...ocr, handwritten: true, count_check: count, photo_index: 2 }, journal: journal(["handwritten", "count"]) })?.title).toBe("手書きの確認");
  });
});
