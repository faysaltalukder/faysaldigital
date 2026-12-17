(() => {
  "use strict";

  const MAX_FILE_BYTES = 20 * 1024 * 1024;
  const MAX_PAGES = 60;
  const RENDER_SCALE = 1.6;
  const API_BASE = String(window.PDF_EDITOR_API_BASE || "").replace(/\/$/, "");
  const $ = (id) => document.getElementById(id);

  const fileInput = $("fileInput");
  const chooseFileButton = $("chooseFileButton");
  const uploadCard = $("uploadCard");
  const editor = $("editor");
  const pagesEl = $("pages");
  const statusEl = $("status");
  const loadingEl = $("loading");
  const loadingText = $("loadingText");
  const selectionBox = $("selectionBox");
  const replacementText = $("replacementText");
  const replaceButton = $("replaceButton");
  const deleteButton = $("deleteButton");
  const downloadButton = $("downloadButton");
  const clearButton = $("clearButton");
  const apiStatus = $("apiStatus");

  let sourceFile = null;
  let sourceBytes = null;
  let sourceDocument = null;
  let previewDocument = null;
  let analysis = null;
  let pageRecords = [];
  let edits = [];
  let editedPdfBlob = null;
  let selected = null;
  let selectedHit = null;
  let originalFileName = "document.pdf";
  let busy = false;
  let backendAvailable = false;

  if (window.pdfjsLib) {
    pdfjsLib.GlobalWorkerOptions.workerSrc =
      "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
  }

  function setStatus(message, isError = false) {
    statusEl.textContent = message;
    statusEl.classList.toggle("error", isError);
  }

  function setLoading(show, message = "Working…") {
    loadingText.textContent = message;
    loadingEl.classList.toggle("hidden", !show);
    busy = show;
    replaceButton.disabled = show || !selected;
    deleteButton.disabled = show || !selected;
    clearButton.disabled = show || edits.length === 0;
    downloadButton.disabled = show || !editedPdfBlob;
  }

  async function fetchWithTimeout(url, options = {}, timeoutMs = 18000) {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetch(url, { ...options, signal: controller.signal });
    } finally {
      window.clearTimeout(timer);
    }
  }

  function apiUrl(path) {
    if (!API_BASE) throw new Error("The PDF processing service has not been configured yet.");
    return `${API_BASE}${path}`;
  }

  async function checkApi() {
    if (!API_BASE) {
      apiStatus.textContent = "Processing service not configured";
      apiStatus.classList.add("offline");
      setStatus("The PDF processing service is not configured yet. Complete the one-time API deployment described in the project README.", true);
      return false;
    }
    try {
      const response = await fetchWithTimeout(apiUrl("/health"), { cache: "no-store" }, 12000);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const payload = await response.json();
      apiStatus.textContent = `Engine ready · ${payload.engine || "PDF"} ${payload.engine_version || ""}`;
      apiStatus.classList.remove("offline");
      backendAvailable = true;
      return true;
    } catch (error) {
      apiStatus.textContent = "Preview available · editing service offline";
      apiStatus.classList.add("offline");
      backendAvailable = false;
      setStatus("The PDF preview is available. Editing needs the separate PDF processing service to be deployed and online.", true);
      return false;
    }
  }

  function clearSelection() {
    if (selectedHit) selectedHit.classList.remove("selected");
    selected = null;
    selectedHit = null;
    selectionBox.innerHTML = '<span class="selection-empty">No text selected yet.</span>';
    replacementText.value = "";
    replacementText.disabled = true;
    replaceButton.disabled = true;
    deleteButton.disabled = true;
  }

  function selectedKey(pageIndex, spanId) {
    return `${pageIndex}:${spanId}`;
  }

  function selectText(pageIndex, span, hitButton) {
    if (busy) return;
    if (selectedHit) selectedHit.classList.remove("selected");
    selected = {
      pageIndex,
      spanId: span.id,
      text: span.text,
      bbox: span.bbox,
      font: span.font,
      size: span.size,
      color: span.color,
      flags: span.flags
    };
    selectedHit = hitButton;
    selectedHit.classList.add("selected");

    selectionBox.innerHTML = "";
    const textNode = document.createElement("div");
    textNode.className = "selection-text";
    textNode.textContent = span.text;
    selectionBox.appendChild(textNode);

    const meta = document.createElement("div");
    meta.className = "selection-meta";
    meta.textContent = `${span.font || "Unknown font"} · ${Number(span.size).toFixed(1)} pt · original font will be reused when possible`;
    selectionBox.appendChild(meta);

    replacementText.disabled = false;
    replaceButton.disabled = false;
    deleteButton.disabled = false;
    replacementText.value = "";
    replacementText.focus();
    setStatus("Text selected. The backend will edit the original PDF text object, not draw over the page preview.");
  }

  function resetEditor() {
    sourceFile = null;
    sourceBytes = null;
    sourceDocument = null;
    previewDocument = null;
    analysis = null;
    pageRecords = [];
    edits = [];
    editedPdfBlob = null;
    clearSelection();
    pagesEl.innerHTML = '<div class="empty-pages">Your PDF pages will appear here.</div>';
    editor.classList.add("hidden");
    uploadCard.classList.remove("hidden");
    downloadButton.disabled = true;
    clearButton.disabled = true;
  }

  async function analyseWithBackend(file) {
    const form = new FormData();
    form.append("file", file, file.name || "document.pdf");
    let response;
    try {
      response = await fetchWithTimeout(apiUrl("/analyze"), { method: "POST", body: form, cache: "no-store" }, 25000);
    } catch (error) {
      throw new Error("Could not connect to the PDF processing service. It may be asleep or not deployed yet.");
    }
    const result = await response.json().catch(() => ({}));
    if (!response.ok) throw new Error(result.detail || `PDF analysis failed (HTTP ${response.status}).`);
    if (!Array.isArray(result.pages)) throw new Error("The PDF processing service returned an unexpected analysis result.");
    return result;
  }

  function makeHitLayer(record, pageAnalysis) {
    const { displayScale, scaleX, scaleY, hitLayer, pageIndex } = record;
    const alreadyEdited = new Set(edits.map((edit) => selectedKey(edit.page, edit.span_id)));

    for (const span of pageAnalysis.spans || []) {
      if (!span.editable || alreadyEdited.has(selectedKey(pageIndex, span.id))) continue;
      const [x0, y0, x1, y1] = span.bbox;
      const left = x0 * scaleX * displayScale;
      const top = y0 * scaleY * displayScale;
      const width = Math.max(5, (x1 - x0) * scaleX * displayScale);
      const height = Math.max(6, (y1 - y0) * scaleY * displayScale);

      const hit = document.createElement("button");
      hit.type = "button";
      hit.className = "text-hit";
      hit.title = span.text;
      hit.setAttribute("aria-label", `Select text: ${span.text}`);
      hit.style.left = `${left}px`;
      hit.style.top = `${top}px`;
      hit.style.width = `${width}px`;
      hit.style.height = `${height}px`;
      hit.addEventListener("click", () => selectText(pageIndex, span, hit));
      hitLayer.appendChild(hit);
      record.hitButtons.push({ element: hit, span });
    }
  }

  async function renderPage(pageNumber) {
    const page = await previewDocument.getPage(pageNumber);
    const baseViewport = page.getViewport({ scale: 1 });
    const pageAnalysis = analysis.pages[pageNumber - 1];
    const availableWidth = Math.max(280, pagesEl.clientWidth - 26);
    const displayScale = Math.min(1, availableWidth / baseViewport.width);
    const displayWidth = baseViewport.width * displayScale;
    const displayHeight = baseViewport.height * displayScale;

    const card = document.createElement("article");
    card.className = "page-card";
    const label = document.createElement("div");
    label.className = "page-label";
    const editableCount = (pageAnalysis.spans || []).filter((span) => span.editable).length;
    label.textContent = `Page ${pageNumber} · ${editableCount} selectable text segments`;

    const stage = document.createElement("div");
    stage.className = "page-stage";
    stage.style.width = `${displayWidth}px`;
    stage.style.height = `${displayHeight}px`;

    const canvas = document.createElement("canvas");
    canvas.className = "page-canvas";
    canvas.width = Math.ceil(baseViewport.width * RENDER_SCALE);
    canvas.height = Math.ceil(baseViewport.height * RENDER_SCALE);
    canvas.style.width = "100%";
    canvas.style.height = "100%";

    const hitLayer = document.createElement("div");
    hitLayer.className = "text-hit-layer";
    stage.append(canvas, hitLayer);
    card.append(label, stage);
    pagesEl.appendChild(card);

    const ctx = canvas.getContext("2d", { alpha: false });
    await page.render({
      canvasContext: ctx,
      viewport: page.getViewport({ scale: RENDER_SCALE }),
      background: "rgb(255,255,255)"
    }).promise;

    const scaleX = baseViewport.width / pageAnalysis.width;
    const scaleY = baseViewport.height / pageAnalysis.height;
    const record = { pageNumber, pageIndex: pageNumber - 1, baseViewport, canvas, hitLayer, displayScale, scaleX, scaleY, hitButtons: [] };
    pageRecords.push(record);
    if (pageAnalysis.rotation === 0 && page.rotation === 0) makeHitLayer(record, pageAnalysis);
  }

  async function renderAllPages() {
    pageRecords = [];
    pagesEl.innerHTML = "";
    for (let pageNumber = 1; pageNumber <= previewDocument.numPages; pageNumber += 1) {
      loadingText.textContent = `Rendering page ${pageNumber} of ${previewDocument.numPages}…`;
      await renderPage(pageNumber);
    }
    if (!pagesEl.children.length) {
      pagesEl.innerHTML = '<div class="empty-pages">No pages could be displayed.</div>';
    }
  }

  async function openPdf(file) {
    if (!file) return;
    if (file.type !== "application/pdf" && !file.name.toLowerCase().endsWith(".pdf")) {
      setStatus("Please choose a PDF file.", true);
      return;
    }
    if (file.size > MAX_FILE_BYTES) {
      setStatus("The current limit is 20 MB per PDF. Please choose a smaller file.", true);
      return;
    }
    if (!window.pdfjsLib) {
      setStatus("The PDF preview library did not load. Check your internet connection and refresh.", true);
      return;
    }

    resetEditor();
    sourceFile = file;
    originalFileName = file.name;
    $("fileName").textContent = file.name;
    setLoading(true, "Opening your PDF…");
    setStatus("Reading the PDF locally and analysing its original text objects…");

    try {
      sourceBytes = new Uint8Array(await file.arrayBuffer());
      sourceDocument = await pdfjsLib.getDocument({ data: sourceBytes.slice() }).promise;
      if (sourceDocument.numPages > MAX_PAGES) {
        throw new Error(`This version supports up to ${MAX_PAGES} pages per PDF.`);
      }

      let analysisError = null;
      try {
        analysis = await analyseWithBackend(file);
        if (analysis.page_count !== sourceDocument.numPages || analysis.pages.length !== sourceDocument.numPages) {
          throw new Error("The preview and editing service disagree about the number of PDF pages.");
        }
        backendAvailable = true;
        apiStatus.textContent = "PDF editing service ready";
        apiStatus.classList.remove("offline");
        for (let i = 0; i < analysis.pages.length; i += 1) {
          if (analysis.pages[i].rotation !== 0) {
            analysis.pages[i].spans = analysis.pages[i].spans.map((span) => ({ ...span, editable: false }));
          }
        }
      } catch (error) {
        analysisError = error;
        backendAvailable = false;
        apiStatus.textContent = "Preview available · editing service offline";
        apiStatus.classList.add("offline");
        // Keep the file open for local preview even when the Python service is
        // missing, sleeping, or not yet deployed. Do not discard the user's PDF.
        const fallbackPages = [];
        for (let pageNumber = 1; pageNumber <= sourceDocument.numPages; pageNumber += 1) {
          const page = await sourceDocument.getPage(pageNumber);
          const viewport = page.getViewport({ scale: 1 });
          fallbackPages.push({
            page: pageNumber - 1,
            width: viewport.width,
            height: viewport.height,
            rotation: page.rotate || 0,
            spans: []
          });
        }
        analysis = { page_count: sourceDocument.numPages, pages: fallbackPages, warnings: [] };
      }

      previewDocument = sourceDocument;
      edits = [];
      editedPdfBlob = null;
      editor.classList.remove("hidden");
      uploadCard.classList.add("hidden");
      $("pageCount").textContent = `${sourceDocument.numPages} ${sourceDocument.numPages === 1 ? "page" : "pages"}`;
      await renderAllPages();
      downloadButton.disabled = true;
      clearButton.disabled = true;

      if (analysisError) {
        setStatus(`PDF opened successfully for preview. Editing is temporarily unavailable because the processing service could not be reached: ${analysisError.message} Deploy or wake the Render service, then refresh this page to edit.`, true);
      } else {
        const selectable = analysis.pages.reduce((sum, page) => sum + page.spans.filter((span) => span.editable).length, 0);
        setStatus(selectable
          ? `PDF ready. ${selectable} selectable text segments found. Click the text you want to change.`
          : "No editable horizontal text was found. This may be a scanned PDF or contain outlined text.", !selectable);
      }
    } catch (error) {
      console.error(error);
      resetEditor();
      setStatus(error && error.message ? error.message : "Could not open this PDF.", true);
    } finally {
      setLoading(false);
      fileInput.value = "";
    }
  }

  async function requestEditedPdf(nextEdits) {
    if (!sourceFile) throw new Error("Please open a PDF first.");
    const form = new FormData();
    form.append("file", sourceFile, sourceFile.name || "document.pdf");
    form.append("edits_json", JSON.stringify(nextEdits));

    let response;
    try {
      response = await fetch(apiUrl("/edit"), { method: "POST", body: form, cache: "no-store" });
    } catch (error) {
      throw new Error("Could not connect to the PDF processor. Check the API service and try again.");
    }
    if (!response.ok) {
      const result = await response.json().catch(() => ({}));
      throw new Error(result.detail || `PDF editing failed (HTTP ${response.status}).`);
    }
    const blob = await response.blob();
    if (!blob.size || blob.type !== "application/pdf") throw new Error("The editing service returned an invalid PDF.");
    return { blob, warnings: response.headers.get("X-PDF-Editor-Warnings") || "" };
  }

  async function applyEdit(text) {
    if (!selected || busy) return;
    const cleanText = String(text || "").trim();
    const nextEdits = [...edits, { page: selected.pageIndex, span_id: selected.spanId, text: cleanText }];
    const selectionLabel = selected.text;
    setLoading(true, "Editing the original PDF text…");
    setStatus("The server is removing the selected text object and inserting replacement text into the original PDF…");

    try {
      const result = await requestEditedPdf(nextEdits);
      const outputBytes = new Uint8Array(await result.blob.arrayBuffer());
      const nextPreview = await pdfjsLib.getDocument({ data: outputBytes }).promise;
      edits = nextEdits;
      editedPdfBlob = result.blob;
      previewDocument = nextPreview;
      clearSelection();
      await renderAllPages();
      clearButton.disabled = false;
      downloadButton.disabled = false;
      const message = cleanText
        ? `Replaced “${selectionLabel.slice(0, 55)}${selectionLabel.length > 55 ? "…" : ""}” in the original PDF.`
        : `Removed “${selectionLabel.slice(0, 55)}${selectionLabel.length > 55 ? "…" : ""}” from the original PDF.`;
      setStatus(result.warnings ? `${message} Note: ${result.warnings}` : `${message} Review the preview, then download the edited PDF.`, Boolean(result.warnings));
    } catch (error) {
      console.error(error);
      setStatus(error && error.message ? error.message : "The PDF could not be edited.", true);
    } finally {
      setLoading(false);
    }
  }

  async function clearAllChanges() {
    if (!edits.length || busy) return;
    setLoading(true, "Restoring the original PDF…");
    try {
      edits = [];
      editedPdfBlob = null;
      previewDocument = sourceDocument;
      clearSelection();
      await renderAllPages();
      clearButton.disabled = true;
      downloadButton.disabled = true;
      setStatus("All changes have been cleared. The original PDF is restored.");
    } catch (error) {
      setStatus("Could not restore the original preview. Please reopen the PDF.", true);
    } finally {
      setLoading(false);
    }
  }

  function downloadEditedPdf() {
    if (!editedPdfBlob || busy) return;
    const url = URL.createObjectURL(editedPdfBlob);
    const anchor = document.createElement("a");
    const safeName = originalFileName.replace(/\.pdf$/i, "").replace(/[^a-z0-9-_ ]/gi, "").trim() || "document";
    anchor.href = url;
    anchor.download = `${safeName}-edited.pdf`;
    document.body.appendChild(anchor);
    anchor.click();
    anchor.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 30000);
    setStatus("The edited PDF has been downloaded. Its text remains selectable.");
  }

  function rerenderHitBoxes() {
    for (const record of pageRecords) {
      const availableWidth = Math.max(280, pagesEl.clientWidth - 26);
      const displayScale = Math.min(1, availableWidth / record.baseViewport.width);
      const stage = record.canvas.parentElement;
      record.displayScale = displayScale;
      stage.style.width = `${record.baseViewport.width * displayScale}px`;
      stage.style.height = `${record.baseViewport.height * displayScale}px`;
      for (const item of record.hitButtons) {
        const [x0, y0, x1, y1] = item.span.bbox;
        item.element.style.left = `${x0 * record.scaleX * displayScale}px`;
        item.element.style.top = `${y0 * record.scaleY * displayScale}px`;
        item.element.style.width = `${Math.max(5, (x1 - x0) * record.scaleX * displayScale)}px`;
        item.element.style.height = `${Math.max(6, (y1 - y0) * record.scaleY * displayScale)}px`;
      }
    }
  }

  chooseFileButton.addEventListener("click", () => {
    fileInput.value = "";
    fileInput.click();
  });
  fileInput.addEventListener("change", (event) => openPdf(event.target.files && event.target.files[0]));
  replaceButton.addEventListener("click", () => {
    const text = replacementText.value;
    if (!String(text || "").trim()) {
      setStatus("Type replacement text first. To remove the selected text, use the Remove button.", true);
      replacementText.focus();
      return;
    }
    applyEdit(text);
  });
  deleteButton.addEventListener("click", () => applyEdit(""));
  clearButton.addEventListener("click", clearAllChanges);
  downloadButton.addEventListener("click", downloadEditedPdf);

  uploadCard.addEventListener("dragover", (event) => {
    event.preventDefault();
    uploadCard.classList.add("dragging");
  });
  uploadCard.addEventListener("dragleave", () => uploadCard.classList.remove("dragging"));
  uploadCard.addEventListener("drop", (event) => {
    event.preventDefault();
    uploadCard.classList.remove("dragging");
    const file = event.dataTransfer && event.dataTransfer.files && event.dataTransfer.files[0];
    if (file) openPdf(file);
  });
  window.addEventListener("resize", () => {
    if (pageRecords.length) rerenderHitBoxes();
  });

  checkApi();
})();
