"use client";

import { useEffect, useState } from "react";
import { Settings, Building2, Percent, FolderArchive, Shield, Banknote, CalendarRange, Bot, Users, FileCheck2, KeyRound, Wine } from "lucide-react";
import { cn } from "@/lib/utils";
import { TaxPageContent } from "../tax/content";
import { CompanyDocumentsPageContent } from "../company-documents/content";
import { AuditLogPageContent } from "../audit/content";
import { PayrollSettingsContent } from "./payroll-settings";
import { FiscalMonthSettingsContent } from "./fiscal-month-settings";
import { AiSettingsContent } from "./ai-settings";
import { MembersSettingsContent } from "./members-settings";
import { EtaxSettingsContent } from "./etax-settings";
import { ApiKeysSettingsContent } from "./api-keys-settings";
import { EntertainmentSettingsContent } from "./entertainment-settings";
import { BasicSettingsContent } from "./basic-settings";

type SettingsTab = "basic" | "fiscal" | "tax" | "entertainment" | "etax" | "payroll" | "company_documents" | "members" | "ai" | "api_keys" | "audit";

const tabs: { key: SettingsTab; label: string; icon: typeof Settings }[] = [
  { key: "basic", label: "基本情報", icon: Building2 },
  { key: "fiscal", label: "決算月", icon: CalendarRange },
  { key: "tax", label: "消費税計算", icon: Percent },
  { key: "entertainment", label: "交際費・業種", icon: Wine },
  { key: "etax", label: "e-Tax", icon: FileCheck2 },
  { key: "payroll", label: "給与", icon: Banknote },
  { key: "company_documents", label: "会社書類", icon: FolderArchive },
  { key: "members", label: "メンバー・権限", icon: Users },
  { key: "ai", label: "AIの利用", icon: Bot },
  { key: "api_keys", label: "外部連携（APIキー）", icon: KeyRound },
  { key: "audit", label: "監査ログ", icon: Shield },
];

export default function ClientSettingsPage() {
  const [activeTab, setActiveTab] = useState<SettingsTab>("basic");

  // 他の画面から ?tab=company_documents などで直接開けるようにする
  useEffect(() => {
    const t = new URLSearchParams(window.location.search).get("tab");
    if (t && tabs.some((x) => x.key === t)) setActiveTab(t as SettingsTab);
  }, []);

  return (
    <>
      {/* Page Header */}
      <div className="flex flex-wrap items-center justify-between mb-6 gap-2">
        <div>
          <h1 className="text-2xl font-bold text-foreground flex items-center gap-2">
            <Settings className="size-6 text-primary" />
            設定
          </h1>
          <p className="text-muted-foreground text-sm mt-1">
            会社名・住所などの基本情報・決算月・消費税計算・交際費と業種の決まり・e-Tax の提出情報・給与・会社書類（定款・議事録・台帳など）・メンバーと権限・AIの利用・外部連携（APIキー）・監査ログをまとめて管理します。
          </p>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex items-center gap-1 mb-6 overflow-x-auto border-b border-border pb-px">
        {tabs.map((tab) => (
          <button
            key={tab.key}
            onClick={() => setActiveTab(tab.key)}
            className={cn(
              "flex items-center gap-1.5 px-4 py-2 text-sm font-bold transition-colors whitespace-nowrap border-b-2 -mb-px cursor-pointer",
              activeTab === tab.key
                ? "border-primary text-primary"
                : "border-transparent text-muted-foreground hover:text-foreground"
            )}
          >
            <tab.icon className="size-4" />
            {tab.label}
          </button>
        ))}
      </div>

      {/* Content */}
      {activeTab === "basic" && <BasicSettingsContent />}
      {activeTab === "fiscal" && (
        <FiscalMonthSettingsContent onOpenDocuments={() => setActiveTab("company_documents")} />
      )}
      {activeTab === "tax" && <TaxPageContent hideHeader />}
      {activeTab === "entertainment" && <EntertainmentSettingsContent />}
      {activeTab === "etax" && <EtaxSettingsContent />}
      {activeTab === "payroll" && <PayrollSettingsContent />}
      {activeTab === "company_documents" && <CompanyDocumentsPageContent hideHeader />}
      {activeTab === "members" && <MembersSettingsContent />}
      {activeTab === "ai" && <AiSettingsContent />}
      {activeTab === "api_keys" && <ApiKeysSettingsContent />}
      {activeTab === "audit" && <AuditLogPageContent hideHeader />}
    </>
  );
}
