if (window.pdfjsLib) {
  pdfjsLib.GlobalWorkerOptions.workerSrc =
    "https://cdn.jsdelivr.net/npm/pdfjs-dist@3.11.174/build/pdf.worker.min.js";
}

const DB_NAME = "PermitsMobileDB";
const DB_VERSION = 1;

let dbInstance = null;
let cachedPages = [];
let cachedPdfs = [];
let selectedMatch = null;
let currentScale = 1.15;
let currentPagePdfBytes = null;

// تتبع الصفحة الحالية داخل ملف PDF المحدد للانتقال بالأسهم
let activePdfFile = null;
let activePdfName = "";
let activePageIndex = 0;
let activePdfTotalPages = 0;

const el = {
  bundleInput: document.getElementById("bundleInput"),
  importBtn: document.getElementById("importBtn"),
  clearBtn: document.getElementById("clearBtn"),
  bundleStats: document.getElementById("bundleStats"),
  searchInput: document.getElementById("searchInput"),
  searchBtn: document.getElementById("searchBtn"),
  resultsCount: document.getElementById("resultsCount"),
  resultsList: document.getElementById("resultsList"),
  previewTitle: document.getElementById("previewTitle"),
  previewPlaceholder: document.getElementById("previewPlaceholder"),
  previewControls: document.getElementById("previewControls"),
  zoomOutBtn: document.getElementById("zoomOutBtn"),
  zoomInBtn: document.getElementById("zoomInBtn"),
  zoomLabel: document.getElementById("zoomLabel"),
  pageCanvas: document.getElementById("pageCanvas"),
  printBtn: document.getElementById("printBtn"),
  shareBtn: document.getElementById("shareBtn"),
  statusBar: document.getElementById("statusBar"),
  brandLogo: document.getElementById("brandLogo"),
};

// إنشاء عناصر الفلتر وأزرار التنقل بين الصفحات ديناميكياً دون الحاجة لتعديل HTML
let pdfFilterSelect = null;
let prevPageBtn = null;
let nextPageBtn = null;
let pageNavLabel = null;

function initExtraControls() {
  if (!pdfFilterSelect && el.searchInput && el.searchInput.parentElement) {
    pdfFilterSelect = document.createElement("select");
    pdfFilterSelect.id = "pdfFilterSelect";
    pdfFilterSelect.style.padding = "10px 12px";
    pdfFilterSelect.style.fontFamily = "inherit";
    pdfFilterSelect.style.fontSize = "0.95rem";
    pdfFilterSelect.style.border = "1px solid var(--border)";
    pdfFilterSelect.style.borderRadius = "8px";
    pdfFilterSelect.style.background = "var(--white)";
    pdfFilterSelect.style.color = "var(--text)";
    pdfFilterSelect.style.minWidth = "170px";
    pdfFilterSelect.innerHTML = `<option value="__ALL__">كل الملفات (أسمدة ومبيدات)</option>`;
    pdfFilterSelect.addEventListener("change", () => {
      if ((el.searchInput.value || "").trim()) {
        runSearch();
      }
    });
    el.searchInput.parentElement.insertBefore(pdfFilterSelect, el.searchInput);
  }

  if (!prevPageBtn && el.previewControls) {
    prevPageBtn = document.createElement("button");
    prevPageBtn.id = "prevPageBtn";
    prevPageBtn.type = "button";
    prevPageBtn.textContent = "◀ الصفحة السابقة";

    pageNavLabel = document.createElement("span");
    pageNavLabel.id = "pageNavLabel";
    pageNavLabel.className = "muted";
    pageNavLabel.textContent = "صفحة - / -";

    nextPageBtn = document.createElement("button");
    nextPageBtn.id = "nextPageBtn";
    nextPageBtn.type = "button";
    nextPageBtn.textContent = "الصفحة التالية ▶";

    prevPageBtn.addEventListener("click", () => goToRelativePage(-1));
    nextPageBtn.addEventListener("click", () => goToRelativePage(1));

    el.previewControls.appendChild(prevPageBtn);
    el.previewControls.appendChild(pageNavLabel);
    el.previewControls.appendChild(nextPageBtn);
  }
}

function populatePdfFilter(pdfs) {
  initExtraControls();
  if (!pdfFilterSelect) return;
  const prevVal = pdfFilterSelect.value;
  pdfFilterSelect.innerHTML = `<option value="__ALL__">كل الملفات (أسمدة ومبيدات)</option>`;
  for (const pdf of pdfs || []) {
    const opt = document.createElement("option");
    opt.value = pdf.bundle_file;
    opt.textContent = pdf.original_name || pdf.bundle_file;
    pdfFilterSelect.appendChild(opt);
  }
  const exists = Array.from(pdfFilterSelect.options).some((o) => o.value === prevVal);
  pdfFilterSelect.value = exists ? prevVal : "__ALL__";
}

function setStatus(msg) {
  el.statusBar.textContent = msg;
}

function norm(s) {
  let out = (s || "").toLowerCase();
  out = out.replace(/[\u064b-\u065f\u0670\u0640]/g, "");
  out = out.replace(/[أإآ]/g, "ا");
  out = out.replace(/[ىئ]/g, "ي");
  out = out.replace(/ؤ/g, "و");
  out = out.replace(/ة/g, "ه");
  out = out.replace(/[^\p{L}\p{N}\s]/gu, " ");
  return out.replace(/\s+/g, " ").trim();
}

function similarity(a, b) {
  if (!a || !b) return 0;
  if (a === b) return 1;
  const longer = a.length >= b.length ? a : b;
  const shorter = a.length >= b.length ? b : a;
  if (longer.length === 0) return 1;

  const costs = new Array(shorter.length + 1);
  for (let i = 0; i <= longer.length; i++) {
    let lastValue = i;
    for (let j = 0; j <= shorter.length; j++) {
      if (i === 0) {
        costs[j] = j;
      } else if (j > 0) {
        let newValue = costs[j - 1];
        if (longer.charAt(i - 1) !== shorter.charAt(j - 1)) {
          newValue = Math.min(Math.min(newValue, lastValue), costs[j]) + 1;
        }
        costs[j - 1] = lastValue;
        lastValue = newValue;
      }
    }
    if (i > 0) costs[shorter.length] = lastValue;
  }
  const editDist = costs[shorter.length];
  return (longer.length - editDist) / longer.length;
}

function fuzzyPageScore(query, text) {
  const q = norm(query);
  const t = norm(text);
  if (!q || !t) return 0.0;
  if (t.includes(q)) return 1.0;

  const qwords = q.split(" ").filter(Boolean);
  const words = t.split(" ").filter(Boolean);
  if (!qwords.length || !words.length) return 0.0;

  let best = 0.0;
  const span = Math.max(1, qwords.length);
  for (let i = 0; i < words.length; i++) {
    const minN = Math.max(1, span - 1);
    const maxN = Math.min(words.length - i, span + 2);
    for (let n = minN; n <= maxN; n++) {
      const candidate = words.slice(i, i + n).join(" ");
      const score = similarity(q, candidate);
      if (score > best) best = score;
    }
  }

  if (qwords.length > 1) {
    let sum = 0;
    for (const qw of qwords) {
      let maxW = 0;
      for (const w of words) {
        const s = similarity(qw, w);
        if (s > maxW) maxW = s;
      }
      sum += maxW;
    }
    best = Math.max(best, sum / qwords.length);
  }
  return best;
}

function openDB() {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains("meta")) {
        db.createObjectStore("meta", { keyPath: "key" });
      }
      if (!db.objectStoreNames.contains("pdfs")) {
        db.createObjectStore("pdfs", { keyPath: "bundle_file" });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function putItem(storeName, value) {
  return new Promise((resolve, reject) => {
    const tx = dbInstance.transaction(storeName, "readwrite");
    tx.objectStore(storeName).put(value);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function getItem(storeName, key) {
  return new Promise((resolve, reject) => {
    const tx = dbInstance.transaction(storeName, "readonly");
    const req = tx.objectStore(storeName).get(key);
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function clearStore(storeName) {
  return new Promise((resolve, reject) => {
    const tx = dbInstance.transaction(storeName, "readwrite");
    tx.objectStore(storeName).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

function applyLogoFromDataUrl(dataUrl) {
  if (!dataUrl) {
    el.brandLogo.style.display = "none";
    return;
  }
  el.brandLogo.src = dataUrl;
  el.brandLogo.style.display = "block";
}

async function loadLocalState() {
  initExtraControls();
  dbInstance = await openDB();
  const manifestItem = await getItem("meta", "manifest");
  const logoItem = await getItem("meta", "logo");
  if (logoItem && logoItem.dataUrl) {
    applyLogoFromDataUrl(logoItem.dataUrl);
  }
  if (manifestItem && manifestItem.value) {
    cachedPages = manifestItem.value.pages || [];
    cachedPdfs = manifestItem.value.pdfs || [];
    populatePdfFilter(cachedPdfs);
    el.bundleStats.textContent =
      `الحزمة المحفوظة محليًا: ${manifestItem.value.total_pdfs} ملف PDF — ` +
      `${cachedPages.length} صفحة مفهرسة (تاريخ التصدير: ${manifestItem.value.created_at || "غير محدد"})`;
    setStatus("الفهرس جاهز للعمل حتى دون إنترنت.");
  } else {
    populatePdfFilter([]);
    el.bundleStats.textContent = "لم يتم استيراد حزمة بعد.";
    setStatus("جاهز. استورد ملف الحزمة (.zip) للبدء.");
  }
}

async function handleImportZip(file) {
  if (!file) return;
  setStatus("جارٍ فك ضغط الحزمة وحفظ الملفات محليًا...");
  el.importBtn.disabled = true;

  try {
    const zip = await JSZip.loadAsync(file);
    const manifestFile = zip.file("manifest.json");
    if (!manifestFile) {
      throw new Error("الحزمة لا تحتوي على ملف manifest.json.");
    }

    const manifestText = await manifestFile.async("string");
    const manifest = JSON.parse(manifestText);

    await clearStore("pdfs");
    await clearStore("meta");

    const pdfs = manifest.pdfs || [];
    for (let i = 0; i < pdfs.length; i++) {
      const pdfInfo = pdfs[i];
      const zEntry = zip.file(pdfInfo.bundle_file);
      if (!zEntry) {
        throw new Error(`الملف المفقود داخل الحزمة: ${pdfInfo.bundle_file}`);
      }
      const bytes = await zEntry.async("uint8array");
      await putItem("pdfs", {
        bundle_file: pdfInfo.bundle_file,
        original_name: pdfInfo.original_name,
        bytes,
      });
      setStatus(`جارٍ حفظ ملفات PDF (${i + 1} من ${pdfs.length})...`);
    }

    let logoDataUrl = null;
    const logoEntry = zip.file("logo.png");
    if (logoEntry) {
      const base64 = await logoEntry.async("base64");
      logoDataUrl = `data:image/png;base64,${base64}`;
      await putItem("meta", { key: "logo", dataUrl: logoDataUrl });
      applyLogoFromDataUrl(logoDataUrl);
    }

    await putItem("meta", { key: "manifest", value: manifest });
    cachedPages = manifest.pages || [];
    cachedPdfs = manifest.pdfs || [];
    populatePdfFilter(cachedPdfs);

    el.bundleStats.textContent =
      `الحزمة المحفوظة محليًا: ${manifest.total_pdfs} ملف PDF — ` +
      `${cachedPages.length} صفحة مفهرسة (تاريخ التصدير: ${manifest.created_at || "غير محدد"})`;
    el.resultsList.innerHTML = "";
    el.resultsCount.textContent = "تم الاستيراد بنجاح. اختر الملف أو ابحث مباشرة.";
    setStatus(`تم استيراد ${cachedPages.length} صفحة بنجاح والعمل دون إنترنت متاح.`);
  } catch (err) {
    console.error(err);
    setStatus(`تعذر استيراد الحزمة: ${err.message || err}`);
  } finally {
    el.importBtn.disabled = false;
    el.bundleInput.value = "";
  }
}

function runSearch() {
  initExtraControls();
  if (!cachedPages.length) {
    setStatus("استورد حزمة (.zip) أولاً قبل البحث.");
    return;
  }
  const rawQuery = el.searchInput.value || "";
  const q = norm(rawQuery);
  if (!q) {
    setStatus("اكتب الاسم التجاري أولاً.");
    return;
  }

  const selectedPdfFilter = pdfFilterSelect ? pdfFilterSelect.value : "__ALL__";
  const pool =
    selectedPdfFilter && selectedPdfFilter !== "__ALL__"
      ? cachedPages.filter((p) => p.pdf_file === selectedPdfFilter)
      : cachedPages;

  const threshold = q.length >= 6 ? 0.68 : 0.82;
  const matches = [];

  for (const item of pool) {
    const score = fuzzyPageScore(q, item.text || "");
    if (score >= threshold) {
      const snippet = (item.text || "").replace(/\s+/g, " ").trim().slice(0, 220);
      matches.push({ item, score, snippet });
    }
  }

  matches.sort((a, b) => b.score - a.score || a.item.page - b.item.page);
  renderResults(matches);
  el.resultsCount.textContent = `عدد الصفحات المحتملة: ${matches.length}`;
  setStatus(`تم العثور على ${matches.length} صفحة مطابقة.`);
}

function renderResults(matches) {
  el.resultsList.innerHTML = "";
  selectedMatch = null;
  currentPagePdfBytes = null;
  activePdfFile = null;
  el.printBtn.disabled = true;
  el.shareBtn.disabled = true;

  if (!matches.length) {
    el.resultsList.innerHTML = `<div class="muted">لا توجد نتائج مطابقة لهذا الاسم.</div>`;
    return;
  }

  for (const m of matches) {
    const div = document.createElement("div");
    div.className = "result-item";
    div.innerHTML = `
      <div class="result-top">
        <span>صفحة رقم ${m.item.page + 1} (${m.item.pdf_name})</span>
        <span>تشابه ${Math.round(m.score * 100)}%</span>
      </div>
      <div class="result-snippet">${escapeHtml(m.snippet)}</div>
    `;
    div.addEventListener("click", () => {
      document.querySelectorAll(".result-item").forEach((n) => n.classList.remove("active"));
      div.classList.add("active");
      selectMatch(m);
    });
    el.resultsList.appendChild(div);
  }
}

function escapeHtml(str) {
  return str
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");
}

async function extractSinglePageBytes(pdfBytes, pageIndex) {
  const { PDFDocument } = await import("https://cdn.jsdelivr.net/npm/pdf-lib@1.17.1/+esm");
  const srcDoc = await PDFDocument.load(pdfBytes);
  const outDoc = await PDFDocument.create();
  const [copied] = await outDoc.copyPages(srcDoc, [pageIndex]);
  outDoc.addPage(copied);
  return {
    bytes: await outDoc.save(),
    totalPages: srcDoc.getPageCount(),
  };
}

function updatePageNavUi() {
  if (!prevPageBtn || !nextPageBtn || !pageNavLabel) return;
  if (!activePdfFile || activePdfTotalPages <= 0) {
    prevPageBtn.disabled = true;
    nextPageBtn.disabled = true;
    pageNavLabel.textContent = "صفحة - / -";
    return;
  }
  pageNavLabel.textContent = `صفحة ${activePageIndex + 1} من ${activePdfTotalPages}`;
  prevPageBtn.disabled = activePageIndex <= 0;
  nextPageBtn.disabled = activePageIndex >= activePdfTotalPages - 1;
}

async function renderSpecificPdfPage(pdfFile, pdfName, pageIndex, resetScale = false) {
  initExtraControls();
  if (resetScale) currentScale = 1.15;
  el.previewTitle.textContent = `معاينة الصفحة رقم ${pageIndex + 1} (${pdfName || ""})`;
  setStatus(`جارٍ تحميل الصفحة رقم ${pageIndex + 1}...`);

  const pdfRec = await getItem("pdfs", pdfFile);
  if (!pdfRec || !pdfRec.bytes) {
    throw new Error("ملف PDF غير موجود في التخزين المحلي.");
  }

  const extracted = await extractSinglePageBytes(pdfRec.bytes, pageIndex);
  activePdfFile = pdfFile;
  activePdfName = pdfName || pdfRec.original_name || pdfFile;
  activePageIndex = pageIndex;
  activePdfTotalPages = extracted.totalPages;
  currentPagePdfBytes = extracted.bytes;

  await renderCanvasFromBytes(currentPagePdfBytes, currentScale);
  updatePageNavUi();

  el.previewPlaceholder.style.display = "none";
  el.previewControls.style.display = "flex";
  el.pageCanvas.style.display = "inline-block";
  el.printBtn.disabled = false;
  el.shareBtn.disabled = false;
  setStatus(`تمت معاينة الصفحة رقم ${activePageIndex + 1} من ${activePdfTotalPages}.`);
}

async function goToRelativePage(delta) {
  if (!activePdfFile) return;
  const nextIdx = activePageIndex + delta;
  if (nextIdx < 0 || nextIdx >= activePdfTotalPages) return;
  try {
    await renderSpecificPdfPage(activePdfFile, activePdfName, nextIdx, false);
  } catch (err) {
    console.error(err);
    setStatus(`تعذر الانتقال للصفحة: ${err.message || err}`);
  }
}

async function selectMatch(match) {
  selectedMatch = match;
  try {
    await renderSpecificPdfPage(match.item.pdf_file, match.item.pdf_name, match.item.page, true);
  } catch (err) {
    console.error(err);
    setStatus(`تعذر عرض الصفحة: ${err.message || err}`);
  }
}

async function renderCanvasFromBytes(pdfBytes, scale) {
  const loadingTask = pdfjsLib.getDocument({ data: pdfBytes.slice() });
  const pdfDoc = await loadingTask.promise;
  const page = await pdfDoc.getPage(1);
  const viewport = page.getViewport({ scale });

  const canvas = el.pageCanvas;
  const ctx = canvas.getContext("2d");
  canvas.width = viewport.width;
  canvas.height = viewport.height;

  await page.render({ canvasContext: ctx, viewport }).promise;
  el.zoomLabel.textContent = `${Math.round(scale * 100)}%`;
}

async function printCurrentPage() {
  if (!currentPagePdfBytes) return;
  const blob = new Blob([currentPagePdfBytes], { type: "application/pdf" });
  const url = URL.createObjectURL(blob);
  const win = window.open(url, "_blank");
  if (win) {
    win.addEventListener("load", () => {
      try {
        win.print();
      } catch (_) {}
    });
  } else {
    setStatus("اسمح بفتح النوافذ المنبثقة للطباعة أو شارك ملف PDF.");
  }
}

async function shareCurrentPage() {
  if (!currentPagePdfBytes) return;
  const pageNumForName = activePdfFile ? activePageIndex + 1 : (selectedMatch ? selectedMatch.item.page + 1 : 1);
  const fileName = `تصريح_صفحة_${pageNumForName}.pdf`;
  const file = new File([currentPagePdfBytes], fileName, { type: "application/pdf" });

  if (navigator.canShare && navigator.canShare({ files: [file] })) {
    try {
      await navigator.share({
        title: `تصريح صفحة ${pageNumForName}`,
        files: [file],
      });
      setStatus("تمت مشاركة ملف التصريح.");
      return;
    } catch (err) {
      if (err && err.name === "AbortError") return;
    }
  }

  const url = URL.createObjectURL(file);
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  a.click();
  setStatus("تم تنزيل ملف الصفحة للمشاركة اليدوية.");
}

el.importBtn.addEventListener("click", () => el.bundleInput.click());
el.bundleInput.addEventListener("change", (e) => handleImportZip(e.target.files[0]));

el.clearBtn.addEventListener("click", async () => {
  await clearStore("pdfs");
  await clearStore("meta");
  cachedPages = [];
  cachedPdfs = [];
  selectedMatch = null;
  currentPagePdfBytes = null;
  activePdfFile = null;
  activePdfTotalPages = 0;
  populatePdfFilter([]);
  updatePageNavUi();
  el.resultsList.innerHTML = "";
  el.pageCanvas.style.display = "none";
  el.previewControls.style.display = "none";
  el.previewPlaceholder.style.display = "block";
  el.printBtn.disabled = true;
  el.shareBtn.disabled = true;
  el.bundleStats.textContent = "تم مسح البيانات المحلية.";
  setStatus("تم مسح الفهرس وملفات PDF المحلية.");
});

el.searchBtn.addEventListener("click", runSearch);
el.searchInput.addEventListener("keydown", (e) => {
  if (e.key === "Enter") runSearch();
});

el.zoomInBtn.addEventListener("click", async () => {
  if (!currentPagePdfBytes) return;
  currentScale = Math.min(2.5, Number((currentScale + 0.25).toFixed(2)));
  await renderCanvasFromBytes(currentPagePdfBytes, currentScale);
});

el.zoomOutBtn.addEventListener("click", async () => {
  if (!currentPagePdfBytes) return;
  currentScale = Math.max(0.6, Number((currentScale - 0.25).toFixed(2)));
  await renderCanvasFromBytes(currentPagePdfBytes, currentScale);
});

el.printBtn.addEventListener("click", printCurrentPage);
el.shareBtn.addEventListener("click", shareCurrentPage);

if ("serviceWorker" in navigator) {
  window.addEventListener("load", () => {
    navigator.serviceWorker.register("./sw.js").catch(() => {});
  });
}

loadLocalState().catch((err) => {
  console.error(err);
  setStatus("تعذر تهيئة التخزين المحلي في المتصفح.");
});