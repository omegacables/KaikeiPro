import { describe, it, expect } from "vitest";
import { pickPayableAccount } from "./card-payable";

describe("pickPayableAccount", () => {
  it("その会社だけの未払金を、共通の未払金より先に使う", () => {
    const r = pickPayableAccount([
      { id: "shared", name: "未払金", client_id: null },
      { id: "own", name: "未払金", client_id: "c1" },
    ]);
    expect(r?.id).toBe("own");
  });
  it("会社だけのものが無ければ共通の未払金", () => {
    expect(pickPayableAccount([{ id: "s", name: "未払金", client_id: null }])?.id).toBe("s");
  });
  it("未払金が無ければ undefined（未払費用などは使わない）", () => {
    expect(pickPayableAccount([{ id: "x", name: "未払費用", client_id: null }])).toBeUndefined();
  });
});
