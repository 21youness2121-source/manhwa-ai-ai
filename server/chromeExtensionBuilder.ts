import JSZip from "jszip";

export async function buildGeminiBridgeExtensionZip(options: {
  studioOrigin: string;
  pairingToken: string;
}): Promise<Buffer> {
  const zip = new JSZip();
  const originClean = (options.studioOrigin || "http://localhost:3000").replace(/\/+$/, "");

  const manifest = {
    manifest_version: 3,
    name: "Sifr Gemini Web Bridge (Nano Banana 3)",
    version: "1.0.4",
    description:
      "يربط استوديو سِفر للمانهوا مباشرة بواجهة جمناي ويب (Nano Banana 3) لنقل المراجع واستلام اللوحات مع تدوير الحساب عند انتهاء الحصة.",
    permissions: ["storage", "tabs", "scripting", "alarms"],
    host_permissions: [
      "https://gemini.google.com/*",
      "https://*.run.app/*",
      "http://localhost:*/*",
      `${originClean}/*`,
    ],
    background: {
      service_worker: "background.js",
    },
    action: {
      default_popup: "popup.html",
      default_title: "جسر سِفر — جمناي ويب",
    },
    content_scripts: [
      {
        matches: ["https://gemini.google.com/*"],
        js: ["content-gemini.js"],
        run_at: "document_idle",
      },
    ],
  };

  const popupHtml = `<!doctype html>
<html lang="ar" dir="rtl">
<head>
  <meta charset="utf-8" />
  <title>جسر سِفر لجمناي ويب</title>
  <style>
    body { font-family: system-ui, -apple-system, sans-serif; width: 340px; margin: 0; padding: 14px; background: #0e0f12; color: #f4f1ea; }
    h1 { font-size: 15px; margin: 0 0 8px; color: #f59e0b; }
    label { display: block; font-size: 11px; color: #a1a1aa; margin: 8px 0 4px; }
    input { width: 100%; box-sizing: border-box; padding: 7px 9px; border-radius: 6px; border: 1px solid #27272a; background: #18181b; color: #f4f1ea; font-size: 12px; }
    .row { display: flex; gap: 8px; margin-top: 10px; }
    button { flex: 1; padding: 8px 10px; border-radius: 6px; border: 0; cursor: pointer; font-weight: 600; font-size: 12px; }
    .primary { background: #f59e0b; color: #0e0f12; }
    .secondary { background: #27272a; color: #f4f1ea; }
    .danger { background: #dc2626; color: #ffffff; }
    .status { margin-top: 10px; padding: 9px; border-radius: 8px; background: #18181b; border: 1px solid #27272a; font-size: 11px; line-height: 1.6; }
  </style>
</head>
<body>
  <h1>جسر سِفر — جمناي ويب (Nano Banana 3)</h1>
  <label>رابط الاستوديو</label>
  <input id="studioUrl" type="url" placeholder="https://..." />
  <label>رمز الإقران (Pairing Token)</label>
  <input id="pairingToken" type="password" placeholder="sifr_br_..." />
  <label>اسم هذا الملف الشخصي في Chrome (للتعرف عليه)</label>
  <input id="workerLabel" type="text" placeholder="حساب جوجل 1" />
  <div class="row">
    <button id="saveBtn" class="secondary">حفظ الربط</button>
    <button id="toggleBtn" class="primary">تفعيل الاستماع</button>
  </div>
  <div class="row">
    <button id="switchAcctBtn" class="secondary">تبديل حساب جوجل واستئناف</button>
    <button id="openGeminiBtn" class="secondary">فتح جمناي</button>
  </div>
  <div id="statusBox" class="status">جارٍ فحص الحالة...</div>
  <script src="popup.js"></script>
</body>
</html>`;

  const popupJs = `const DEFAULT_URL = ${JSON.stringify(originClean)};
const DEFAULT_TOKEN = ${JSON.stringify(options.pairingToken)};

const studioUrlInput = document.getElementById("studioUrl");
const tokenInput = document.getElementById("pairingToken");
const labelInput = document.getElementById("workerLabel");
const saveBtn = document.getElementById("saveBtn");
const toggleBtn = document.getElementById("toggleBtn");
const switchAcctBtn = document.getElementById("switchAcctBtn");
const openGeminiBtn = document.getElementById("openGeminiBtn");
const statusBox = document.getElementById("statusBox");

function setStatusText(msg) {
  statusBox.textContent = msg;
}

async function loadConfig() {
  const data = await chrome.storage.local.get(["studioUrl", "pairingToken", "workerLabel", "enabled"]);
  studioUrlInput.value = data.studioUrl || DEFAULT_URL;
  tokenInput.value = data.pairingToken || DEFAULT_TOKEN;
  labelInput.value = data.workerLabel || "حساب جمناي الرئيسي";
  toggleBtn.textContent = data.enabled ? "إيقاف الاستماع" : "تفعيل الاستماع";
  refreshServerStatus();
}

async function refreshServerStatus() {
  const studioUrl = studioUrlInput.value.trim().replace(/\\/+$/, "");
  const token = tokenInput.value.trim();
  if (!studioUrl || !token) {
    setStatusText("أدخل رابط الاستوديو ورمز الإقران.");
    return;
  }
  try {
    const tabs = await chrome.tabs.query({ url: studioUrl + "/*" });
    let tab = tabs[0];
    if (!tab) {
      tab = await chrome.tabs.create({ url: studioUrl, active: false });
      await new Promise((r) => setTimeout(r, 2500));
    }
    const results = await chrome.scripting.executeScript({
      target: { tabId: tab.id },
      func: async (targetUrl, tkn) => {
        const res = await fetch(targetUrl + "/api/bridge/status", {
          headers: { "X-Bridge-Token": tkn },
          credentials: "include"
        });
        if (!res.ok) return { ok: false, status: res.status };
        return { ok: true, data: await res.json() };
      },
      args: [studioUrl, token]
    });
    const rObj = results?.[0]?.result;
    if (!rObj || !rObj.ok) {
      setStatusText("تعذر الاتصال بالاستوديو. تأكد من رمز الإقران.");
      return;
    }
    const st = rObj.data;
    const stateLine = st.quotaPaused
      ? "متوقف مؤقتاً بسبب الحصة (" + (st.quotaReason || "بدّل الحساب") + ")"
      : "جاهز للعمل — في الانتظار: " + (st.counts?.pending || 0) + " | قيد التوليد: " + (st.counts?.claimed || 0) + " | مكتمل: " + (st.counts?.completed || 0);
    setStatusText(stateLine);
  } catch (e) {
    setStatusText("تعذر الوصول لخادم الاستوديو. تأكد أن الاستوديو مفتوح.");
  }
}

saveBtn.addEventListener("click", async () => {
  await chrome.storage.local.set({
    studioUrl: studioUrlInput.value.trim().replace(/\\/+$/, ""),
    pairingToken: tokenInput.value.trim(),
    workerLabel: labelInput.value.trim() || "حساب جمناي"
  });
  await refreshServerStatus();
});

toggleBtn.addEventListener("click", async () => {
  const cur = await chrome.storage.local.get(["enabled"]);
  const next = !cur.enabled;
  await chrome.storage.local.set({
    studioUrl: studioUrlInput.value.trim().replace(/\\/+$/, ""),
    pairingToken: tokenInput.value.trim(),
    workerLabel: labelInput.value.trim() || "حساب جمناي",
    enabled: next
  });
  toggleBtn.textContent = next ? "إيقاف الاستماع" : "تفعيل الاستماع";
  chrome.runtime.sendMessage({ type: "SIFR_POLL_NOW" });
});

switchAcctBtn.addEventListener("click", async () => {
  const studioUrl = studioUrlInput.value.trim().replace(/\\/+$/, "");
  const token = tokenInput.value.trim();
  let nextIdx = 1;
  try {
    const tabs = await chrome.tabs.query({ url: studioUrl + "/*" });
    let tab = tabs[0];
    if (tab) {
      const results = await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: async (targetUrl, tkn) => {
          const res = await fetch(targetUrl + "/api/bridge/resume", {
            method: "POST",
            headers: { "Content-Type": "application/json", "X-Bridge-Token": tkn },
            body: JSON.stringify({}),
            credentials: "include"
          });
          return await res.json();
        },
        args: [studioUrl, token]
      });
      const j = results?.[0]?.result;
      if (j && typeof j.suggestedAuthUserIndex === "number") nextIdx = j.suggestedAuthUserIndex;
    }
  } catch {}
  await chrome.tabs.create({ url: "https://gemini.google.com/app?authuser=" + nextIdx });
  chrome.runtime.sendMessage({ type: "SIFR_POLL_NOW" });
  await refreshServerStatus();
});

openGeminiBtn.addEventListener("click", async () => {
  await chrome.tabs.create({ url: "https://gemini.google.com/app" });
});

loadConfig();`;

  const backgroundJs = `const DEFAULT_URL = ${JSON.stringify(originClean)};
const DEFAULT_TOKEN = ${JSON.stringify(options.pairingToken)};
let busyPolling = false;

chrome.runtime.onInstalled.addListener(async () => {
  const existing = await chrome.storage.local.get(["studioUrl", "pairingToken"]);
  if (!existing.studioUrl) {
    await chrome.storage.local.set({ studioUrl: DEFAULT_URL, pairingToken: DEFAULT_TOKEN, enabled: true });
  }
  chrome.alarms.create("sifrBridgePoll", { periodInMinutes: 0.25 });
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === "sifrBridgePoll") {
    void pollNextJob();
  }
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "SIFR_POLL_NOW") {
    void pollNextJob().then(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg?.type === "SIFR_JOB_RESULT") {
    void submitJobResult(msg).then((res) => sendResponse(res));
    return true;
  }
  if (msg?.type === "SIFR_QUOTA_HIT") {
    void reportQuotaHit(msg).then((res) => sendResponse(res));
    return true;
  }
  return false;
});

async function getCfg() {
  const cfg = await chrome.storage.local.get(["studioUrl", "pairingToken", "workerLabel", "enabled"]);
  return {
    studioUrl: (cfg.studioUrl || DEFAULT_URL).replace(/\\/+$/, ""),
    token: cfg.pairingToken || DEFAULT_TOKEN,
    workerLabel: cfg.workerLabel || "Chrome Gemini Bridge",
    enabled: cfg.enabled !== false,
  };
}

async function callStudioApi(studioUrl, endpoint, options = {}) {
  const tabs = await chrome.tabs.query({ url: studioUrl + "/*" });
  let tab = tabs[0];
  if (!tab) {
    tab = await chrome.tabs.create({ url: studioUrl, active: false });
    await new Promise((r) => setTimeout(r, 3000));
  }
  
  const results = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: async (targetUrl, method, headers, bodyData) => {
      try {
        const res = await fetch(targetUrl, {
          method: method || "GET",
          headers: headers || {},
          body: bodyData ? JSON.stringify(bodyData) : undefined,
          credentials: "include"
        });
        const text = await res.text();
        let data;
        try { data = JSON.parse(text); } catch { data = { raw: text }; }
        return { ok: res.ok, status: res.status, data };
      } catch (err) {
        return { ok: false, error: String(err) };
      }
    },
    args: [studioUrl + endpoint, options.method || "GET", options.headers || {}, options.body]
  });

  const resObj = results?.[0]?.result;
  if (resObj && resObj.ok) {
    return resObj.data;
  }
  throw new Error(resObj?.error || "Scripting API call failed");
}

async function fetchRefAsBase64(studioUrl, url) {
  const full = url.startsWith("http") || url.startsWith("data:") ? url : studioUrl + url;
  if (full.startsWith("data:")) {
    const comma = full.indexOf(",");
    const mime = full.slice(5, comma).split(";")[0] || "image/png";
    return { mime, base64: full.slice(comma + 1) };
  }
  const tabs = await chrome.tabs.query({ url: studioUrl + "/*" });
  let tab = tabs[0];
  if (!tab) tab = await chrome.tabs.create({ url: studioUrl, active: false });
  
  const results = await chrome.scripting.executeScript({
    target: { tabId: tab.id },
    func: async (fetchUrl) => {
      const r = await fetch(fetchUrl, { credentials: "include" });
      const blob = await r.blob();
      const buf = await blob.arrayBuffer();
      const bytes = new Uint8Array(buf);
      let bin = "";
      for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
      return { type: blob.type || "image/png", b64: btoa(bin) };
    },
    args: [full]
  });
  const fetched = results?.[0]?.result;
  if (!fetched) throw new Error("Failed fetching ref image");
  return { mime: fetched.type, base64: fetched.b64 };
}

async function pollNextJob() {
  if (busyPolling) return;
  const cfg = await getCfg();
  if (!cfg.enabled || !cfg.studioUrl || !cfg.token) return;
  busyPolling = true;
  try {
    const data = await callStudioApi(cfg.studioUrl, "/api/bridge/jobs/next?worker=" + encodeURIComponent(cfg.workerLabel), {
      headers: { "X-Bridge-Token": cfg.token }
    });
    if (data.paused || !data.job) return;

    // Ensure we have an active Gemini Web chat tab (/app or /image)
    let tabs = await chrome.tabs.query({ url: "https://gemini.google.com/*" });
    let targetTab = tabs.find(t => t.url && (t.url.includes("/app") || t.url.includes("/image")));
    if (!targetTab) {
      targetTab = tabs[0];
      if (targetTab) {
        await chrome.tabs.update(targetTab.id, { url: "https://gemini.google.com/app", active: true });
      } else {
        targetTab = await chrome.tabs.create({ url: "https://gemini.google.com/app", active: true });
      }
      await new Promise((r) => setTimeout(r, 4000));
    } else {
      // Make sure it's active
      await chrome.tabs.update(targetTab.id, { active: true });
    }

    const hydratedRefs = [];
    for (const ref of (data.job.references || []).slice(0, 4)) {
      try {
        const b64 = await fetchRefAsBase64(cfg.studioUrl, ref.url);
        hydratedRefs.push({ name: ref.name, kind: ref.kind, ...b64 });
      } catch {}
    }

    await chrome.tabs.sendMessage(targetTab.id, {
      type: "SIFR_EXECUTE_GEMINI_JOB",
      job: data.job,
      hydratedRefs,
    });
  } catch (err) {
    console.warn("Sifr poll error", err);
  } finally {
    busyPolling = false;
  }
}

async function submitJobResult(msg) {
  const cfg = await getCfg();
  try {
    await callStudioApi(cfg.studioUrl, "/api/bridge/jobs/" + encodeURIComponent(msg.jobId) + "/complete", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Bridge-Token": cfg.token,
      },
      body: {
        imageDataUrl: msg.imageDataUrl,
        imageUrl: msg.imageUrl,
      }
    });
    return { ok: true };
  } catch {
    return { ok: false };
  }
}

async function reportQuotaHit(msg) {
  const cfg = await getCfg();
  try {
    await callStudioApi(cfg.studioUrl, "/api/bridge/jobs/" + encodeURIComponent(msg.jobId || "none") + "/quota-hit", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Bridge-Token": cfg.token,
      },
      body: { reason: msg.reason || "انتهت حصة توليد الصور على الحساب الحالي" }
    });
    return { ok: true };
  } catch {
    return { ok: false };
  }
}`;

  const contentGeminiJs = `const QUOTA_PATTERNS = [
  /reached your image generation limit/i,
  /limit for generating images/i,
  /try again later/i,
  /quota exceeded/i,
  /upgrade to.*advanced/i,
  /وصلت إلى الحد/i,
  /تجاوزت الحد/i,
  /انتهت الحصة/i,
];

function checkQuotaBanner() {
  const text = document.body?.innerText || "";
  return QUOTA_PATTERNS.find((re) => re.test(text)) ? text.slice(0, 200) : null;
}

function base64ToFile(base64, mime, filename) {
  const bin = atob(base64);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return new File([arr], filename, { type: mime });
}

function collectVisibleGeneratedImages() {
  return Array.from(document.querySelectorAll("img"))
    .filter((img) => {
      const src = img.currentSrc || img.src || "";
      if (!src) return false;
      const w = img.naturalWidth || img.width || 0;
      const h = img.naturalHeight || img.height || 0;
      if (w < 256 || h < 256) return false;
      return src.includes("googleusercontent.com") || src.startsWith("blob:") || src.startsWith("data:image/");
    })
    .map((img) => img.currentSrc || img.src);
}

async function imageSrcToDataUrl(src) {
  if (src.startsWith("data:image/")) return src;
  const resp = await fetch(src);
  const blob = await resp.blob();
  return await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => resolve(String(reader.result));
    reader.onerror = reject;
    reader.readAsDataURL(blob);
  });
}

async function runJobInGeminiDom(job, hydratedRefs) {
  const quotaBefore = checkQuotaBanner();
  if (quotaBefore) {
    await chrome.runtime.sendMessage({ type: "SIFR_QUOTA_HIT", jobId: job.id, reason: quotaBefore });
    return;
  }

  const beforeImages = new Set(collectVisibleGeneratedImages());

  // 1. Find prompt editor on Gemini Web
  const editor =
    document.querySelector('div[contenteditable="true"][role="textbox"]') ||
    document.querySelector('rich-textarea div[contenteditable="true"]') ||
    document.querySelector("textarea");

  if (!editor) {
    throw new Error("لم يتم العثور على مربع الكتابة في صفحة جمناي.");
  }

  // 2. Attach reference sheets via paste event into editor
  if (Array.isArray(hydratedRefs) && hydratedRefs.length > 0) {
    const dt = new DataTransfer();
    hydratedRefs.forEach((ref, idx) => {
      const ext = ref.mime.includes("png") ? "png" : "jpg";
      const file = base64ToFile(ref.base64, ref.mime, "ref-" + (idx + 1) + "." + ext);
      dt.items.add(file);
    });
    editor.focus();
    const pasteEvt = new ClipboardEvent("paste", {
      bubbles: true,
      cancelable: true,
      clipboardData: dt,
    });
    editor.dispatchEvent(pasteEvt);
    await new Promise((r) => setTimeout(r, 1200));
  }

  // 3. Inject image generation instruction + exact prompt
  const promptText =
    "Generate a crisp anime/manhwa webtoon illustration panel matching the attached character & background reference sheets strictly (NO text, NO speech bubbles, aspect ratio " +
    (job.aspectRatio || "2:3") +
    "):\\n\\n" +
    (job.prompt || job.compactPrompt || "");

  editor.focus();
  if (editor.tagName === "TEXTAREA") {
    editor.value = promptText;
    editor.dispatchEvent(new Event("input", { bubbles: true }));
  } else {
    editor.textContent = promptText;
    editor.dispatchEvent(new InputEvent("input", { bubbles: true, data: promptText }));
  }
  await new Promise((r) => setTimeout(r, 600));

  // 4. Click Send button
  const sendBtn =
    document.querySelector('button[aria-label*="Send" i]') ||
    document.querySelector('button[aria-label*="إرسال"]') ||
    document.querySelector('button.send-button');
  if (sendBtn) {
    sendBtn.click();
  } else {
    editor.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", code: "Enter", bubbles: true }));
  }

  // 5. Wait up to 90s for new rendered image or quota banner
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    const quotaNow = checkQuotaBanner();
    if (quotaNow) {
      await chrome.runtime.sendMessage({ type: "SIFR_QUOTA_HIT", jobId: job.id, reason: quotaNow });
      return;
    }
    const afterImages = collectVisibleGeneratedImages();
    const newImg = afterImages.find((src) => !beforeImages.has(src));
    if (newImg) {
      const dataUrl = await imageSrcToDataUrl(newImg);
      await chrome.runtime.sendMessage({
        type: "SIFR_JOB_RESULT",
        jobId: job.id,
        imageDataUrl: dataUrl,
      });
      return;
    }
  }
  throw new Error("انتهت مهلة انتظار الصورة من جمناي ويب.");
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "SIFR_EXECUTE_GEMINI_JOB" && msg.job) {
    void runJobInGeminiDom(msg.job, msg.hydratedRefs || [])
      .then(() => sendResponse({ ok: true }))
      .catch((err) => sendResponse({ ok: false, error: String(err?.message || err) }));
    return true;
  }
  return false;
});`;

  const readmeAr = `تعليمات تثبيت إضافة «جسر سِفر — جمناي ويب (Nano Banana 3)» في Chrome:
1. فك الضغط عن هذا المجلد على جهازك.
2. افتح Chrome واكتب في شريط العنوان: chrome://extensions
3. فعّل "وضع المطورين" (Developer mode) في أعلى الزاوية.
4. اضغط "تحميل إضافة غير مضغوطة" (Load unpacked) واختر المجلد.
5. افتح تبويباً لـ https://gemini.google.com/app وسجّل الدخول بحساب جوجل.
6. احرص على بقاء تبويب استوديو سِفر مفتوحاً في المتصفح لتمكين الجسر من جلب المهام بسلاسة دون قيود المصادقة.`;

  zip.file("manifest.json", JSON.stringify(manifest, null, 2));
  zip.file("popup.html", popupHtml);
  zip.file("popup.js", popupJs);
  zip.file("background.js", backgroundJs);
  zip.file("content-gemini.js", contentGeminiJs);
  zip.file("README-AR.txt", readmeAr);

  return await zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}
