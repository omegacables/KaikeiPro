import { describe, it, expect } from "vitest";
import { normalizeClientProfile, type ClientProfileInput } from "./client-profile";

const base: ClientProfileInput = {
  name: "株式会社テスト",
  business_type: "雑貨の卸売業",
  postal_code: "",
  address: "",
  telephone: "",
  email: "",
  invoice_registration_number: "",
  capital_amount: "",
};

describe("normalizeClientProfile", () => {
  it("空欄は null にし、会社名の前後の空白を取る", () => {
    const { value, errors } = normalizeClientProfile({ ...base, name: "  株式会社テスト " }, { includeCapital: true });
    expect(errors).toEqual([]);
    expect(value).toEqual({
      name: "株式会社テスト",
      business_type: "雑貨の卸売業",
      postal_code: null,
      address: null,
      telephone: null,
      email: null,
      invoice_registration_number: null,
      capital_amount: null,
    });
  });

  it("会社名が空ならエラー", () => {
    expect(normalizeClientProfile({ ...base, name: " " }, { includeCapital: false }).errors).toHaveLength(1);
  });

  it("登録番号は全角・小文字・ハイフン入りでも T＋13桁にそろえる", () => {
    const { value, errors } = normalizeClientProfile(
      { ...base, invoice_registration_number: "ｔ１２３４-５６７８-９０１２３" },
      { includeCapital: false },
    );
    expect(errors).toEqual([]);
    expect(value.invoice_registration_number).toBe("T1234567890123");
  });

  it("登録番号の桁が足りなければエラー", () => {
    const { errors } = normalizeClientProfile({ ...base, invoice_registration_number: "T123" }, { includeCapital: false });
    expect(errors[0]).toContain("T＋数字13桁");
  });

  it("資本金はカンマ・円・全角を取り除いて数にする", () => {
    expect(normalizeClientProfile({ ...base, capital_amount: "１０,０００,０００円" }, { includeCapital: true }).value.capital_amount).toBe(10_000_000);
  });

  it("資本金に数字以外が入っていたらエラー", () => {
    expect(normalizeClientProfile({ ...base, capital_amount: "1千万" }, { includeCapital: true }).errors).toHaveLength(1);
  });

  it("個人事業主（includeCapital=false）では資本金を保存する項目に入れない", () => {
    const { value } = normalizeClientProfile({ ...base, capital_amount: "100" }, { includeCapital: false });
    expect("capital_amount" in value).toBe(false);
  });

  it("郵便番号は7桁ならハイフンを入れてそろえる", () => {
    expect(normalizeClientProfile({ ...base, postal_code: "１０００００１" }, { includeCapital: false }).value.postal_code).toBe("100-0001");
    expect(normalizeClientProfile({ ...base, postal_code: "100-000" }, { includeCapital: false }).errors).toHaveLength(1);
  });

  it("Macの日本語入力の「−」（マイナス記号）や長音「ー」もハイフンにそろえる", () => {
    expect(normalizeClientProfile({ ...base, telephone: "03\u22121111\u22122222" }, { includeCapital: false }).value.telephone).toBe("03-1111-2222");
    expect(normalizeClientProfile({ ...base, telephone: "０３ー１１１１ー２２２２" }, { includeCapital: false }).value.telephone).toBe("03-1111-2222");
    expect(normalizeClientProfile({ ...base, postal_code: "100\u22120001" }, { includeCapital: false }).value.postal_code).toBe("100-0001");
    expect(normalizeClientProfile({ ...base, invoice_registration_number: "T1234\u2212567890123" }, { includeCapital: false }).value.invoice_registration_number).toBe("T1234567890123");
  });

  it("メールアドレスの形を確かめる", () => {
    expect(normalizeClientProfile({ ...base, email: "abc" }, { includeCapital: false }).errors).toHaveLength(1);
    expect(normalizeClientProfile({ ...base, email: "info@example.com" }, { includeCapital: false }).value.email).toBe("info@example.com");
  });
});
