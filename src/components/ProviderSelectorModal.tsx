import { Check, Copy, Cpu, Download, ExternalLink, Image as ImageIcon, KeyRound, Loader2, Play, RefreshCw, ShieldCheck, X } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { resolveProviderCapabilities } from "../lib/providerCapabilities";
import type { ProviderQuotaEntry } from "../lib/quotaFailover";
import type { ProviderDescriptor, StudioProject } from "../types/studio";

interface BridgeStatusSummary {
  pairingToken: string;
  extensionConnected: boolean;
  lastExtensionHeartbeatAt: string | null;
  lastExtensionLabel: string | null;
  quotaPaused: boolean;
  quotaPausedAt: string | null;
  quotaReason: string | null;
  suggestedAuthUserIndex: number;
  counts: {
    pending: number;
    claimed: number;
    completed: number;
    failed: number;
  };
}

interface ProviderSelectorModalProps {
  project: StudioProject;
  onUpdateProject: (updater: (prev: StudioProject) => StudioProject) => void;
  onClose: () => void;
  onNotify: (msg: string, isError?: boolean) => void;
}

export function ProviderSelectorModal({
  project,
  onUpdateProject,
  onClose,
  onNotify,
}: ProviderSelectorModalProps) {
  const [providers, setProviders] = useState<ProviderDescriptor[]>([]);
  const [quotas, setQuotas] = useState<Record<string, ProviderQuotaEntry>>({});
  const [bridgeStatus, setBridgeStatus] = useState<BridgeStatusSummary | null>(null);
  const [rotatingToken, setRotatingToken] = useState(false);
  const [resumingBridge, setResumingBridge] = useState(false);
  const [loading, setLoading] = useState(true);
  const [testingId, setTestingId] = useState<string | null>(null);
  const [customTextModelInput, setCustomTextModelInput] = useState(
    project.selectedTextModel || "gemini-helium",
  );
  const [customImageModelInput, setCustomImageModelInput] = useState(
    project.selectedImageModel || "gemini-3.1-flash-lite-image",
  );

  const selectedTextProviderId = project.selectedTextProviderId || "gemini-server";
  const selectedImageProviderId = project.selectedImageProviderId || "gemini-image";

  const fetchProviders = useCallback(async () => {
    setLoading(true);
    try {
      const [provRes, quotaRes, bridgeRes] = await Promise.all([
        fetch("/api/providers"),
        fetch("/api/quotas"),
        fetch(`/api/bridge/status?projectId=${encodeURIComponent(project.id)}`),
      ]);
      if (provRes.ok) {
        const json = await provRes.json();
        setProviders(Array.isArray(json.providers) ? json.providers : []);
      }
      if (quotaRes.ok) {
        const qJson = (await quotaRes.json()) as { entries?: ProviderQuotaEntry[] };
        if (Array.isArray(qJson.entries)) {
          const map: Record<string, ProviderQuotaEntry> = {};
          for (const entry of qJson.entries) map[entry.providerId] = entry;
          setQuotas(map);
        }
      }
      if (bridgeRes.ok) {
        const bJson = (await bridgeRes.json()) as BridgeStatusSummary;
        setBridgeStatus(bJson);
      }
    } catch {
      // ignore offline error
    } finally {
      setLoading(false);
    }
  }, [project.id]);

  useEffect(() => {
    void fetchProviders();
    const timer = window.setInterval(() => {
      void fetch(`/api/bridge/status?projectId=${encodeURIComponent(project.id)}`)
        .then((r) => (r.ok ? r.json() : null))
        .then((bJson) => {
          if (bJson) setBridgeStatus(bJson as BridgeStatusSummary);
        })
        .catch(() => {});
    }, 5000);
    return () => window.clearInterval(timer);
  }, [fetchProviders, project.id]);

  const textProviders = providers.filter((p) => p.kind === "text");
  const imageProviders = providers.filter((p) => p.kind === "image");
  const activeTextMeta = textProviders.find((p) => p.id === selectedTextProviderId);
  const activeImageMeta = imageProviders.find((p) => p.id === selectedImageProviderId);

  const handleSelectTextProvider = (p: ProviderDescriptor) => {
    const nextModel = p.availableModels?.[0] || p.model;
    setCustomTextModelInput(nextModel);
    onUpdateProject((prev) => ({
      ...prev,
      selectedTextProviderId: p.id,
      selectedTextModel: nextModel,
      updatedAt: new Date().toISOString().slice(0, 10),
    }));
    onNotify(`تم تحديد مزود النص: ${p.label} (${nextModel}).`);
  };

  const handleSelectImageProvider = (providerId: string, defaultModel: string) => {
    setCustomImageModelInput(defaultModel);
    onUpdateProject((prev) => ({
      ...prev,
      selectedImageProviderId: providerId,
      selectedImageModel: defaultModel,
      updatedAt: new Date().toISOString().slice(0, 10),
    }));
    onNotify(`تم تحديد مزود الرسم: ${providerId} (${defaultModel}).`);
  };

  const handleCopyPairingToken = async () => {
    const tok = bridgeStatus?.pairingToken;
    if (!tok) return;
    try {
      await navigator.clipboard.writeText(tok);
      onNotify("تم نسخ رمز إقران الإضافة.");
    } catch {
      onNotify("انسخ الرمز يدويًا من الحقل.", true);
    }
  };

  const handleRotatePairingToken = async () => {
    setRotatingToken(true);
    try {
      const res = await fetch("/api/bridge/token", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ rotate: true }),
      });
      if (res.ok) {
        const json = (await res.json()) as { pairingToken?: string };
        if (json.pairingToken) {
          setBridgeStatus((prev) => (prev ? { ...prev, pairingToken: json.pairingToken! } : prev));
          onNotify("تم توليد رمز إقران جديد — حمّل الإضافة أو حدّث الرمز داخلها.");
        }
      }
    } finally {
      setRotatingToken(false);
    }
  };

  const handleResumeBridgeQueue = async () => {
    setResumingBridge(true);
    try {
      const res = await fetch("/api/bridge/resume", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({}),
      });
      if (res.ok) {
        const bJson = (await res.json()) as BridgeStatusSummary;
        setBridgeStatus(bJson);
        onNotify("تم استئناف طابور جسر جمناي ويب.");
      }
    } catch {
      onNotify("تعذّر استئناف طابور الجسر.", true);
    } finally {
      setResumingBridge(false);
    }
  };

  const handleTest = async (providerId: string, model?: string) => {
    setTestingId(providerId);
    try {
      const res = await fetch("/api/providers/test", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ providerId, model }),
      });
      const json = await res.json();
      if (!res.ok) {
        onNotify(json.error || "هذا المزود غير مهيأ على الخادم بعد.", true);
        return;
      }
      onNotify(`الاتصال ناجح: ${json.provider} / ${json.model} (${json.durationMs}ms)`);
    } catch {
      onNotify("تعذّر الاتصال بالخادم المحلي.", true);
    } finally {
      setTestingId(null);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="اختيار مزود الخدمة والنموذج"
      className="fixed inset-0 z-50 bg-black/60 backdrop-blur-xs flex items-center justify-center p-4"
    >
      <div className="w-full max-w-3xl max-h-[90vh] overflow-y-auto bg-sheet border border-line rounded-2xl shadow-2xl p-6 space-y-6">
        <div className="flex items-start justify-between gap-4 border-b border-line pb-4">
          <div>
            <h2 className="font-display text-2xl font-bold text-ink">
              اختيار مزود الخدمة والنموذج
            </h2>
            <p className="text-xs text-muted mt-1 leading-relaxed">
              حدّد بنفسك مزود الكتابة والسيناريو ومزود رسم اللوحات والنموذج المستخدم لكل تشغيل. المفاتيح تُقرأ حصريًا من{" "}
              <strong className="text-ink">Settings &gt; Secrets</strong> أو ملف <code className="font-mono-tabular">.env</code> على الخادم.
            </p>
          </div>
          <div className="flex items-center gap-2 shrink-0">
            <button
              type="button"
              onClick={() => void fetchProviders()}
              className="p-2 text-muted hover:text-ink rounded-lg hover:bg-subtle cursor-pointer"
              title="تحديث حالة المزودات"
            >
              <RefreshCw className={`w-4 h-4 ${loading ? "animate-spin" : ""}`} />
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="إغلاق"
              className="p-2 text-muted hover:text-ink rounded-lg hover:bg-subtle cursor-pointer"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Automatic Failover Guarantee Banner */}
        <div className="px-3.5 py-2.5 rounded-lg bg-paper border border-line flex items-start gap-2 text-xs text-ink">
          <ShieldCheck className="w-4 h-4 text-emerald-600 shrink-0 mt-0.5" />
          <p className="leading-relaxed">
            <span className="font-semibold">التحويل التلقائي مفعّل:</span>{" "}
            عند نفاد الحصة اليومية لأي مزود أو ظهور خطأ <span dir="ltr" className="font-mono">429</span>،
            يُحوَّل الطلب للمزود المهيأ التالي مع الحفاظ الكامل على مراجع الشخصيات والأزياء والمواقع والـ{" "}
            <span dir="ltr" className="font-mono">seed</span>.
          </p>
        </div>

        {/* TEXT PROVIDER + MODEL SELECTION */}
        <section className="space-y-3">
          <div className="flex items-center gap-2 text-sm font-semibold text-ink">
            <Cpu className="w-4 h-4 text-accent" />
            <span>1. مزود النص والسيناريو وتخطيط اللوحات</span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {textProviders.map((p) => {
              const active = selectedTextProviderId === p.id;
              return (
                <div
                  key={p.id}
                  onClick={() => handleSelectTextProvider(p)}
                  className={`p-3.5 rounded-xl border cursor-pointer transition-colors space-y-2 ${
                    active ? "border-accent bg-accent/5" : "border-line bg-paper hover:border-line-strong"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-ink">{p.label}</span>
                    <span
                      className={`text-[11px] font-medium shrink-0 whitespace-nowrap ${
                        p.configured
                          ? "text-emerald-700 dark:text-emerald-400"
                          : "text-amber-700 dark:text-amber-400"
                      }`}
                    >
                      {p.configured ? "جاهز" : "بانتظار مفتاح الخادم"}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <p className="font-mono-tabular text-muted truncate min-w-0">
                      <span className="ml-1">الافتراضي:</span>
                      <span dir="ltr" className="inline-block">{p.model}</span>
                    </p>
                    {quotas[p.id] && (
                      <span
                        dir="ltr"
                        className={`font-mono tabular-nums font-semibold shrink-0 ${
                          quotas[p.id].status === "exhausted"
                            ? "text-red-700 dark:text-red-400"
                            : quotas[p.id].status === "low" || quotas[p.id].status === "cooldown"
                              ? "text-amber-700 dark:text-amber-400"
                              : "text-emerald-700 dark:text-emerald-400"
                        }`}
                        title={quotas[p.id].realUnitNoteAr}
                      >
                        {quotas[p.id].source === "unlimited"
                          ? `بلا حد · ${quotas[p.id].usedToday} اليوم`
                          : quotas[p.id].liveBalanceText
                            ? quotas[p.id].liveBalanceText
                            : quotas[p.id].source === "live"
                              ? `${quotas[p.id].remaining}/${quotas[p.id].dailyLimit} حيّ`
                              : quotas[p.id].customLimitSet
                                ? `${quotas[p.id].remaining}/${quotas[p.id].dailyLimit}`
                                : `نُفّذ ${quotas[p.id].usedToday} اليوم`}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center justify-between gap-2 pt-1">
                    <span className="text-[11px] text-accent font-medium flex items-center gap-1">
                      {active && <Check className="w-3.5 h-3.5" />}
                      <span>{active ? "مفعّل حاليًا" : "اضغط للاختيار"}</span>
                    </span>
                    <button
                      type="button"
                      disabled={!p.configured || testingId === p.id}
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleTest(p.id, active ? customTextModelInput : undefined);
                      }}
                      className="px-2.5 py-1 text-[11px] border border-line-strong rounded hover:bg-subtle text-ink disabled:opacity-40 cursor-pointer"
                    >
                      {testingId === p.id ? (
                        <Loader2 className="w-3 h-3 animate-spin" />
                      ) : (
                        "اختبار"
                      )}
                    </button>
                  </div>
                </div>
              );
            })}
          </div>

          <div className="bg-paper border border-line rounded-xl p-4 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <label className="text-xs font-semibold text-ink">
                النموذج المحدد للمزود ({selectedTextProviderId}):
              </label>
              <span className="text-[11px] text-muted">
                اختر من النماذج المقترحة أو أدخل معرف النموذج المطلوب
              </span>
            </div>
            {activeTextMeta?.availableModels && activeTextMeta.availableModels.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {Array.from(new Set(activeTextMeta.availableModels)).map((m) => {
                  const chosen = customTextModelInput === m;
                  return (
                    <button
                      key={`${selectedTextProviderId}-${m}`}
                      type="button"
                      onClick={() => {
                        setCustomTextModelInput(m);
                        onUpdateProject((prev) => ({
                          ...prev,
                          selectedTextModel: m,
                          updatedAt: new Date().toISOString().slice(0, 10),
                        }));
                        onNotify(`حُدّد النموذج: ${m}`);
                      }}
                      className={`px-2.5 py-1 text-[11px] font-mono-tabular rounded border cursor-pointer ${
                        chosen
                          ? "bg-accent text-white dark:text-slate-950 border-accent"
                          : "bg-sheet border-line-strong text-ink hover:bg-subtle"
                      }`}
                    >
                      {m}
                    </button>
                  );
                })}
              </div>
            )}
            <div className="flex gap-2">
              <input
                type="text"
                dir="ltr"
                value={customTextModelInput}
                onChange={(e) => setCustomTextModelInput(e.target.value)}
                placeholder="اسم النموذج مثل gemini-helium أو gpt-4.1..."
                className="flex-1 px-3 py-1.5 text-xs font-mono-tabular bg-sheet border border-line rounded-md text-ink"
              />
              <button
                type="button"
                onClick={() => {
                  const val = customTextModelInput.trim();
                  if (!val) return;
                  onUpdateProject((prev) => ({
                    ...prev,
                    selectedTextModel: val,
                    updatedAt: new Date().toISOString().slice(0, 10),
                  }));
                  onNotify(`تم حفظ النموذج: ${val}`);
                }}
                className="px-3.5 py-1.5 text-xs font-medium bg-accent text-white dark:text-slate-950 rounded-md hover:bg-accent-hover cursor-pointer"
              >
                اعتماد النموذج
              </button>
            </div>
            {activeTextMeta && (
              <div className="p-2.5 rounded-lg bg-sheet border border-line text-[11px] space-y-1">
                <p className="font-semibold text-ink">
                  حالة الترخيص: <span className="font-normal text-muted">{activeTextMeta.commercialUseSummary}</span>
                </p>
                <p className="text-muted">
                  المفاتيح المطلوبة في Settings &gt; Secrets:{" "}
                  <span dir="ltr" className="font-mono-tabular text-ink">{activeTextMeta.envVarsRequired.join(" · ")}</span>
                </p>
              </div>
            )}
          </div>
        </section>

        {/* IMAGE PROVIDER + CHECKPOINT SELECTION */}
        <section className="space-y-3 pt-2 border-t border-line">
          <div className="flex items-center gap-2 text-sm font-semibold text-ink">
            <ImageIcon className="w-4 h-4 text-accent" />
            <span>2. مزود رسم اللوحات ونموذج التوليد (Image Adapter)</span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
            {imageProviders.map((p) => {
              const active = selectedImageProviderId === p.id;
              return (
                <div
                  key={p.id}
                  onClick={() => handleSelectImageProvider(p.id, p.availableModels?.[0] || p.model)}
                  className={`p-3.5 rounded-xl border cursor-pointer transition-colors space-y-1.5 ${
                    active ? "border-accent bg-accent/5" : "border-line bg-paper hover:border-line-strong"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-xs font-semibold text-ink">{p.label}</span>
                    <span
                      className={`text-[10px] font-medium shrink-0 whitespace-nowrap ${
                        p.configured
                          ? "text-emerald-700 dark:text-emerald-400"
                          : "text-amber-700 dark:text-amber-400"
                      }`}
                    >
                      {p.configured ? "جاهز" : "معلّق"}
                    </span>
                  </div>
                  <div className="flex items-center justify-between gap-2 text-[11px]">
                    <p dir="ltr" className="font-mono-tabular text-muted truncate min-w-0 text-right">{p.model}</p>
                    {quotas[p.id] && (
                      <span
                        dir="ltr"
                        className={`font-mono tabular-nums font-semibold shrink-0 ${
                          quotas[p.id].status === "exhausted"
                            ? "text-red-700 dark:text-red-400"
                            : quotas[p.id].status === "low" || quotas[p.id].status === "cooldown"
                              ? "text-amber-700 dark:text-amber-400"
                              : "text-emerald-700 dark:text-emerald-400"
                        }`}
                        title={quotas[p.id].realUnitNoteAr}
                      >
                        {quotas[p.id].source === "unlimited"
                          ? `بلا حد · ${quotas[p.id].usedToday} اليوم`
                          : quotas[p.id].liveBalanceText
                            ? quotas[p.id].liveBalanceText
                            : quotas[p.id].source === "live"
                              ? `${quotas[p.id].remaining}/${quotas[p.id].dailyLimit} حيّ`
                              : quotas[p.id].customLimitSet
                                ? `${quotas[p.id].remaining}/${quotas[p.id].dailyLimit}`
                                : `نُفّذ ${quotas[p.id].usedToday} اليوم`}
                      </span>
                    )}
                  </div>
                  <p className="text-[10px] text-muted leading-snug">
                    {(() => {
                      const adapterKey = p.id === "custom-image" ? "openai-compatible" : p.id;
                      const caps = resolveProviderCapabilities(adapterKey, p.model);
                      const supportsRefs =
                        quotas[p.id]?.supportsImageRefs ??
                        (caps.maxImageRefs > 0);
                      if (!supportsRefs) {
                        return "نص فقط — بدون صور مرجعية (يُستبعد عند تفعيل قفل المراجع)";
                      }
                      const extras: string[] = [];
                      if (caps.supportsRegionalPrompter) extras.push("تقسيم المناطق BREAK");
                      if (caps.supportsControlNet) extras.push("ControlNet");
                      if (caps.supportsADetailer) extras.push("ADetailer");
                      if (caps.maxRefDimensionPx) extras.push(`مرجع ≤ ${caps.maxRefDimensionPx}px`);
                      return `يدعم ${caps.maxImageRefs} صور مرجعية${extras.length > 0 ? ` · ${extras.join(" · ")}` : ""}`;
                    })()}
                  </p>
                  <div className="flex items-center justify-between gap-2 pt-1">
                    <span className="text-[11px] text-accent font-medium flex items-center gap-1">
                      {active && <Check className="w-3.5 h-3.5" />}
                      <span>{active ? "مفعّل حاليًا" : "اختيار للوحات"}</span>
                    </span>
                    <a
                      href={p.termsUrl}
                      target="_blank"
                      rel="noreferrer"
                      onClick={(e) => e.stopPropagation()}
                      className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-medium border border-line-strong rounded hover:bg-subtle text-ink"
                      title="فتح صفحة المزود الرسمية في تبويب جديد"
                    >
                      <span>رابط الموقع</span>
                      <span aria-hidden="true">↗</span>
                    </a>
                  </div>
                </div>
              );
            })}

            {/* Gemini Web Chrome Extension Bridge Card (Nano Banana 3) */}
            <div
              onClick={() => handleSelectImageProvider("gemini-web-bridge", "nano-banana-3-web")}
              className={`p-3.5 rounded-xl border cursor-pointer transition-colors space-y-1.5 ${
                selectedImageProviderId === "gemini-web-bridge"
                  ? "border-accent bg-accent/5"
                  : "border-line bg-paper hover:border-line-strong"
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-ink">
                  جسر جمناي ويب (Nano Banana 3)
                </span>
                <span
                  className={`text-[10px] font-medium shrink-0 whitespace-nowrap ${
                    bridgeStatus?.quotaPaused
                      ? "text-amber-700 dark:text-amber-400"
                      : bridgeStatus?.extensionConnected
                        ? "text-emerald-700 dark:text-emerald-400"
                        : "text-muted"
                  }`}
                >
                  {bridgeStatus?.quotaPaused
                    ? "متوقف: نفدت حصة الحساب"
                    : bridgeStatus?.extensionConnected
                      ? "متصل بإضافة Chrome"
                      : "بانتظار ربط الإضافة"}
                </span>
              </div>
              <p dir="ltr" className="text-[11px] font-mono-tabular text-muted text-right">
                gemini.google.com · Chrome Extension Bridge
              </p>
              <p className="text-[10px] text-muted leading-snug">
                يرسل البرومبت + صور الشخصيات والبيئة المرجعية مباشرة لحسابك على جمناي ويب ويدعم تبديل حساب جوجل عند نفاد الحد.
              </p>
              <div className="flex items-center justify-between gap-2 pt-1">
                <span className="text-[11px] text-accent font-medium flex items-center gap-1">
                  {selectedImageProviderId === "gemini-web-bridge" && <Check className="w-3.5 h-3.5" />}
                  <span>
                    {selectedImageProviderId === "gemini-web-bridge" ? "مفعّل حاليًا" : "اختيار للوحات"}
                  </span>
                </span>
                <span className="text-[10px] font-mono tabular-nums text-muted">
                  طابور: {bridgeStatus?.counts?.pending ?? 0} انتظار · {bridgeStatus?.counts?.completed ?? 0} مكتمل
                </span>
              </div>
            </div>

            <div
              onClick={() => handleSelectImageProvider("manual-studio", "استيراد وتنسيق يدوي")}
              className={`p-3.5 rounded-xl border cursor-pointer transition-colors space-y-1.5 ${
                selectedImageProviderId === "manual-studio"
                  ? "border-accent bg-accent/5"
                  : "border-line bg-paper hover:border-line-strong"
              }`}
            >
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-ink">استيراد / رسم يدوي</span>
                <span className="text-[10px] font-medium text-emerald-700 dark:text-emerald-400">
                  متاح دائمًا
                </span>
              </div>
              <p className="text-[11px] text-muted">رفع لوحاتك أو نسخ أوامر ComfyUI JSON</p>
              <span className="text-[11px] text-accent font-medium flex items-center gap-1 pt-1">
                {selectedImageProviderId === "manual-studio" && <Check className="w-3.5 h-3.5" />}
                <span>{selectedImageProviderId === "manual-studio" ? "مفعّل حاليًا" : "اختيار"}</span>
              </span>
            </div>
          </div>

          {/* Dedicated Gemini Web Chrome Extension Setup & Queue Panel */}
          <div className="bg-paper border border-line rounded-xl p-4 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h3 className="text-xs font-bold text-ink">
                  إضافة Chrome لجسر جمناي ويب (Nano Banana 3)
                </h3>
                <p className="text-[11px] text-muted mt-0.5">
                  تعمل الإضافة مع متصفحك الفعلي: تستقبل اللوحة والصور المرجعية، تولّد الصورة داخل gemini.google.com، وترفعها تلقائيًا للاستوديو.
                </p>
              </div>
              <a
                href="/api/bridge/extension.zip"
                download="sifr-gemini-web-bridge.zip"
                onClick={() => onNotify("بدأ تنزيل حزمة إضافة Chrome (مضبوطة برمز إقرانك الحالي).")}
                className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold bg-accent text-white dark:text-slate-950 rounded-md hover:bg-accent-hover shrink-0"
              >
                <Download className="w-3.5 h-3.5" />
                <span>تنزيل الإضافة (ZIP)</span>
              </a>
            </div>

            {bridgeStatus?.quotaPaused && (
              <div className="p-3 rounded-lg bg-amber-50/80 dark:bg-amber-950/30 border border-amber-400/60 text-xs space-y-2">
                <p className="font-semibold text-amber-900 dark:text-amber-200">
                  توقّف الطابور مؤقتًا لانتهاء الحصة: {bridgeStatus.quotaReason || "بلغ الحساب الحد المسموح"}
                </p>
                <div className="flex flex-wrap items-center gap-2">
                  <a
                    href={`https://gemini.google.com/app?authuser=${bridgeStatus.suggestedAuthUserIndex}`}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md border border-amber-500/60 bg-sheet text-ink font-medium hover:bg-subtle"
                  >
                    <ExternalLink className="w-3.5 h-3.5" />
                    <span>افتح جمناي بحساب جوجل التالي (#{bridgeStatus.suggestedAuthUserIndex})</span>
                  </a>
                  <button
                    type="button"
                    disabled={resumingBridge}
                    onClick={() => void handleResumeBridgeQueue()}
                    className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md bg-emerald-600 text-white font-semibold hover:bg-emerald-700 disabled:opacity-50 cursor-pointer"
                  >
                    {resumingBridge ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <Play className="w-3.5 h-3.5" />}
                    <span>استئناف الطابور بعد التبديل</span>
                  </button>
                </div>
              </div>
            )}

            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-1.5 text-[11px] text-muted shrink-0">
                <KeyRound className="w-3.5 h-3.5" />
                <span>رمز الإقران (Pairing Token):</span>
              </div>
              <input
                type="text"
                readOnly
                dir="ltr"
                value={bridgeStatus?.pairingToken || "جارٍ التحميل..."}
                className="flex-1 min-w-[200px] px-2.5 py-1 text-[11px] font-mono bg-sheet border border-line rounded text-ink"
              />
              <button
                type="button"
                onClick={() => void handleCopyPairingToken()}
                className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] border border-line-strong rounded hover:bg-subtle text-ink cursor-pointer"
              >
                <Copy className="w-3 h-3" />
                <span>نسخ</span>
              </button>
              <button
                type="button"
                disabled={rotatingToken}
                onClick={() => void handleRotatePairingToken()}
                className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] border border-line-strong rounded hover:bg-subtle text-ink disabled:opacity-40 cursor-pointer"
              >
                <RefreshCw className={`w-3 h-3 ${rotatingToken ? "animate-spin" : ""}`} />
                <span>تدوير الرمز</span>
              </button>
            </div>

            <ol className="list-decimal list-inside text-[11px] text-muted space-y-1 leading-relaxed">
              <li>نزّل ملف <span dir="ltr" className="font-mono text-ink">sifr-gemini-web-bridge.zip</span> وفك ضغطه في مجلد على جهازك.</li>
              <li>افتح <span dir="ltr" className="font-mono text-ink">chrome://extensions</span> ← فعّل وضع المطوّر ← اختر <strong>Load unpacked</strong> واختر المجلد.</li>
              <li>افتح تبويب <span dir="ltr" className="font-mono text-ink">gemini.google.com</span> وسجّل دخولك؛ عند نفاد حصة الحساب تتوقف العقدة بأمان لتبدّل الحساب وتضغط «استئناف الطابور».</li>
            </ol>
          </div>

          <div className="bg-paper border border-line rounded-xl p-4 space-y-2.5">
            <label className="block text-xs font-semibold text-ink">
              نموذج الرسم / Checkpoint ({selectedImageProviderId}):
            </label>
            {activeImageMeta?.availableModels && activeImageMeta.availableModels.length > 0 && (
              <div className="flex flex-wrap gap-1.5">
                {Array.from(new Set(activeImageMeta.availableModels)).map((m) => {
                  const chosen = customImageModelInput === m;
                  return (
                    <button
                      key={`${selectedImageProviderId}-${m}`}
                      type="button"
                      onClick={() => {
                        setCustomImageModelInput(m);
                        onUpdateProject((prev) => ({
                          ...prev,
                          selectedImageModel: m,
                          updatedAt: new Date().toISOString().slice(0, 10),
                        }));
                        onNotify(`حُدّد نموذج الرسم: ${m}`);
                      }}
                      className={`px-2.5 py-1 text-[11px] font-mono-tabular rounded border cursor-pointer ${
                        chosen
                          ? "bg-accent text-white dark:text-slate-950 border-accent"
                          : "bg-sheet border-line-strong text-ink hover:bg-subtle"
                      }`}
                    >
                      {m}
                    </button>
                  );
                })}
              </div>
            )}
            <div className="flex gap-2">
              <input
                type="text"
                dir="ltr"
                value={customImageModelInput}
                onChange={(e) => setCustomImageModelInput(e.target.value)}
                placeholder="اسم الـ Checkpoint أو Image Model..."
                className="flex-1 px-3 py-1.5 text-xs font-mono-tabular bg-sheet border border-line rounded-md text-ink"
              />
              <button
                type="button"
                onClick={() => {
                  const val = customImageModelInput.trim();
                  if (!val) return;
                  onUpdateProject((prev) => ({
                    ...prev,
                    selectedImageModel: val,
                    updatedAt: new Date().toISOString().slice(0, 10),
                  }));
                  onNotify(`تم حفظ نموذج الرسم: ${val}`);
                }}
                className="px-3.5 py-1.5 text-xs font-medium bg-accent text-white dark:text-slate-950 rounded-md hover:bg-accent-hover cursor-pointer"
              >
                اعتماد
              </button>
            </div>
            {activeImageMeta && (
              <div className="p-2.5 rounded-lg bg-sheet border border-line text-[11px] space-y-1.5">
                <p className="font-semibold text-ink">
                  تنبيه الاستخدام التجاري: <span className="font-normal text-muted">{activeImageMeta.commercialUseSummary}</span>
                </p>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <p className="text-muted">
                    المتغيرات المطلوبة في Settings &gt; Secrets:{" "}
                    <span dir="ltr" className="font-mono-tabular text-ink">{activeImageMeta.envVarsRequired.join(" · ")}</span>
                  </p>
                  <a
                    href={activeImageMeta.termsUrl}
                    target="_blank"
                    rel="noreferrer"
                    className="inline-flex items-center gap-1 text-xs font-medium text-accent hover:underline"
                  >
                    <span>صفحة المزود الرسمية</span>
                    <span aria-hidden="true">↗</span>
                  </a>
                </div>
                <p className="text-amber-700 dark:text-amber-400">
                  {activeImageMeta.termsWarning}
                </p>
              </div>
            )}
            {/noobai|flux\.1-dev/i.test(customImageModelInput) && (
              <p className="text-[11px] font-semibold text-red-700 dark:text-red-400">
                تحذير تجاري: النموذج «{customImageModelInput}» يحمل قيودًا تمنع الاستخدام التجاري — استبدله بـ animagine-xl-4.0-opt.safetensors أو FLUX.1-schnell أو gpt-image-1.
              </p>
            )}
          </div>
        </section>
      </div>
    </div>
  );
}
