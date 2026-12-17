(() => {
  "use strict";

  const RENDER_SCALE = 1.6;
  const $ = (id) => document.getElementById(id);

  const fileInput = $("fileInput");
  const uploadCard = $("uploadCard");
  const editor = $("editor");
  const pagesEl = $("pages");
  const statusEl = $("status");
  const loadingEl = $("loading");
  const loadingText = $("loadingText");
  const selectionBox = $("selectionBox");
  const replacementText = $("replacementText");
  const fontChoice = $("fontChoice");
  const replaceButton = $("replaceButton");
  const deleteButton = $("deleteButton");
  const downloadButton = $("downloadButton");
  const clearButton = $("clearButton");

  let pdfDocument = null;
  let pageRecords = [];
  let selected = null;
  let selectedHit = null;
  let originalFileName = "document.pdf";

  if (window.pdfjsLib) {
    pdfjsLib.GlobalWorkerOptions.workerSrc =
      "https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js";
  }

  function setStatus(message, isError = false) {
    statusEl.textContent = message;
    statusEl.classList.toggle("error", isError);
  }

  function setLoading(show, message = "Loading PDF…") {
    loadingText.textContent = message;
    loadingEl.classList.toggle("hidden", !show);
  }

  function clearSelection() {
    if (selectedHit) selectedHit.classList.remove("selected");
    selected = null;
    selectedHit = null;
    selectionBox.innerHTML = '<span class="selection-empty">No text selected yet.</span>';
    replacementText.value = "";
    replacementText.disabled = true;
    fontChoice.disabled = true;
    replaceButton.disabled = true;
    deleteButton.disabled = true;
  }

  function selectText(pageIndex, rect, text, fontSize, hitButton) {
    if (selectedHit) selectedHit.classList.remove("selected");
    selected = { pageIndex, rect, text, fontSize };
    selectedHit = hitButton;
    selectedHit.classList.add("selected");

    selectionBox.innerHTML = "";
    const label = document.createElement("div");
    label.className = "selection-text";
    label.textContent = text;
    selectionBox.appendChild(label);

    replacementText.disabled = false;
    fontChoice.disabled = false;
    replaceButton.disabled = false;
    deleteButton.disabled = false;
    replacementText.value = "";
    replacementText.focus();
    setStatus("Text selected. Enter replacement text or remove this line.");
  }

  function paintEdits(record) {
    const ctx = record.editCanvas.getContext("2d");
    ctx.clearRect(0, 0, record.editCanvas.width, record.editCanvas.height);

    for (const edit of record.edits) {
      const scale = RENDER_SCALE;
      const padding = 2.2 * scale;
      const x = Math.max(0, edit.rect.x * scale - padding);
      const y = Math.max(0, edit.rect.y * scale - padding);
      const w = Math.min(record.editCanvas.width - x, edit.rect.w * scale + padding * 2);
      const h = Math.min(record.editCanvas.height - y, edit.rect.h * scale + padding * 2);

      ctx.fillStyle = "#ffffff";
      ctx.fillRect(x, y, w, h);

      const newText = (edit.text || "").replace(/\s+/g, " ").trim();
      if (!newText) continue;

      let fontSize = Math.max(5, Math.min(edit.fontSize || 10, edit.rect.h * 0.88));
      const fontFamily = edit.fontFamily || "Arial";
      const maxWidth = Math.max(8, edit.rect.w * scale - 8 * scale);

      ctx.textBaseline = "middle";
      ctx.fillStyle = "#171717";
      ctx.font = `${fontSize * scale}px ${fontFamily}`;

      while (ctx.measureText(newText).width > maxWidth && fontSize > 5.2) {
        fontSize -= 0.4;
        ctx.font = `${fontSize * scale}px ${fontFamily}`;
      }

      ctx.save();
      ctx.beginPath();
      ctx.rect(edit.rect.x * scale, edit.rect.y * scale, edit.rect.w * scale, edit.rect.h * scale);
      ctx.clip();
      ctx.fillText(
        newText,
        (edit.rect.x + 2) * scale,
        (edit.rect.y + edit.rect.h / 2) * scale,
        maxWidth
      );
      ctx.restore();
    }
  }

  function resetEditor() {
    pdfDocument = null;
    pageRecords = [];
    clearSelection();
    pagesEl.innerHTML = '<div class="empty-pages">Your PDF pages will appear here.</div>';
    editor.classList.add("hidden");
    uploadCard.classList.remove("hidden");
    downloadButton.disabled = true;
    clearButton.disabled = true;
  }

  async function renderPage(pageNumber) {
    const page = await pdfDocument.getPage(pageNumber);
    const baseViewport = page.getViewport({ scale: 1 });
    const availableWidth = Math.max(280, pagesEl.clientWidth - 26);
    const displayScale = Math.min(1, availableWidth / baseViewport.width);
    const displayWidth = baseViewport.width * displayScale;
    const displayHeight = baseViewport.height * displayScale;

    const card = document.createElement("article");
    card.className = "page-card";

    const label = document.createElement("div");
    label.className = "page-label";
    label.textContent = `Page ${pageNumber}`;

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

    const editCanvas = document.createElement("canvas");
    editCanvas.className = "edit-canvas";
    editCanvas.width = canvas.width;
    editCanvas.height = canvas.height;
    editCanvas.style.width = "100%";
    editCanvas.style.height = "100%";

    const hitLayer = document.createElement("div");
    hitLayer.className = "text-hit-layer";

    stage.append(canvas, editCanvas, hitLayer);
    card.append(label, stage);
    pagesEl.appendChild(card);

    const ctx = canvas.getContext("2d", { alpha: false });
    ctx.fillStyle = "#ffffff";
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    await page.render({
      canvasContext: ctx,
      viewport: page.getViewport({ scale: RENDER_SCALE }),
      background: "rgb(255,255,255)"
    }).promise;

    const record = {
      pageNumber,
      baseViewport,
      canvas,
      editCanvas,
      hitLayer,
      displayScale,
      edits: [],
      hitButtons: []
    };
    pageRecords.push(record);

    const textContent = await page.getTextContent();
    for (const item of textContent.items) {
      if (!item.str || !item.str.trim() || !item.transform) continue;

      const tx = pdfjsLib.Util.transform(baseViewport.transform, item.transform);
      const fontHeight = Math.hypot(tx[2], tx[3]);
      if (!Number.isFinite(fontHeight) || fontHeight < 2) continue;

      const rect = {
        x: Math.max(0, tx[4]),
        y: Math.max(0, tx[5] - fontHeight * 1.03),
        w: Math.max(3, item.width),
        h: Math.max(4, fontHeight * 1.28)
      };
      rect.w = Math.min(rect.w, Math.max(0, baseViewport.width - rect.x));
      rect.h = Math.min(rect.h, Math.max(0, baseViewport.height - rect.y));
      if (rect.w <= 1 || rect.h <= 1) continue;

      const hit = document.createElement("button");
      hit.type = "button";
      hit.className = "text-hit";
      hit.title = item.str;
      hit.setAttribute("aria-label", `Select text: ${item.str}`);
      hit.style.left = `${rect.x * displayScale}px`;
      hit.style.top = `${rect.y * displayScale}px`;
      hit.style.width = `${Math.max(4, rect.w * displayScale)}px`;
      hit.style.height = `${Math.max(5, rect.h * displayScale)}px`;
      hit.addEventListener("click", () => {
        selectText(pageNumber - 1, rect, item.str, fontHeight * 0.88, hit);
      });
      hitLayer.appendChild(hit);
      record.hitButtons.push(hit);
    }
  }

  async function openPdf(file) {
    if (!file) return;
    if (file.type !== "application/pdf" && !file.name.toLowerCase().endsWith(".pdf")) {
      setStatus("Please choose a PDF file.", true);
      return;
    }
    if (file.size > 50 * 1024 * 1024) {
      setStatus("This first version supports PDFs up to 50 MB. Please choose a smaller file.", true);
      return;
    }
    if (!window.pdfjsLib || !window.jspdf) {
      setStatus("The PDF libraries could not load. Check your internet connection and refresh the page.", true);
      return;
    }

    resetEditor();
    originalFileName = file.name;
    $("fileName").textContent = file.name;
    setLoading(true, "Reading PDF…");
    setStatus("Opening your PDF…");

    try {
      const bytes = new Uint8Array(await file.arrayBuffer());
      pdfDocument = await pdfjsLib.getDocument({ data: bytes }).promise;
      if (pdfDocument.numPages > 80) {
        throw new Error("This first version is limited to 80 pages to keep browser memory use manageable.");
      }

      pagesEl.innerHTML = "";
      editor.classList.remove("hidden");
      uploadCard.classList.add("hidden");
      $("pageCount").textContent = `${pdfDocument.numPages} ${pdfDocument.numPages === 1 ? "page" : "pages"}`;

      for (let pageNumber = 1; pageNumber <= pdfDocument.numPages; pageNumber += 1) {
        loadingText.textContent = `Rendering page ${pageNumber} of ${pdfDocument.numPages}…`;
        await renderPage(pageNumber);
      }

      downloadButton.disabled = false;
      clearButton.disabled = false;
      setStatus("PDF ready. Click a line of English text to select it.");
    } catch (error) {
      resetEditor();
      console.error(error);
      setStatus(error && error.message ? error.message : "Could not open this PDF. It may be damaged or password protected.", true);
    } finally {
      setLoading(false);
      fileInput.value = "";
    }
  }

  function applyEdit(text) {
    if (!selected) return;
    const pageRecord = pageRecords[selected.pageIndex];
    if (!pageRecord) return;

    pageRecord.edits.push({
      rect: { ...selected.rect },
      text,
      fontSize: selected.fontSize,
      fontFamily: fontChoice.value || "Arial"
    });

    if (selectedHit) selectedHit.classList.add("edited");
    paintEdits(pageRecord);
    clearSelection();
    clearButton.disabled = false;
    setStatus(text ? "Replacement applied. You can select another line or download the PDF." : "Selected text removed.");
  }

  function clearAllChanges() {
    for (const record of pageRecords) {
      record.edits = [];
      for (const hit of record.hitButtons) hit.classList.remove("edited");
      paintEdits(record);
    }
    clearSelection();
    setStatus("All edits have been cleared.");
  }

  async function downloadEditedPdf() {
    if (!pageRecords.length || !window.jspdf) return;
    setLoading(true, "Preparing your edited PDF…");
    downloadButton.disabled = true;

    try {
      const { jsPDF } = window.jspdf;
      const first = pageRecords[0];
      const firstWidth = first.baseViewport.width;
      const firstHeight = first.baseViewport.height;
      const output = new jsPDF({
        unit: "pt",
        format: [firstWidth, firstHeight],
        orientation: firstWidth > firstHeight ? "landscape" : "portrait",
        compress: true,
        putOnlyUsedFonts: true
      });

      for (let index = 0; index < pageRecords.length; index += 1) {
        const record = pageRecords[index];
        loadingText.textContent = `Preparing page ${index + 1} of ${pageRecords.length}…`;

        const merged = document.createElement("canvas");
        merged.width = record.canvas.width;
        merged.height = record.canvas.height;
        const ctx = merged.getContext("2d", { alpha: false });
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, merged.width, merged.height);
        ctx.drawImage(record.canvas, 0, 0);
        ctx.drawImage(record.editCanvas, 0, 0);

        const image = merged.toDataURL("image/jpeg", 0.96);
        const width = record.baseViewport.width;
        const height = record.baseViewport.height;

        if (index > 0) output.addPage([width, height], width > height ? "landscape" : "portrait");
        output.addImage(image, "JPEG", 0, 0, width, height, undefined, "FAST");
        merged.width = 1;
        merged.height = 1;
      }

      const safeName = originalFileName.replace(/\.pdf$/i, "").replace(/[^a-z0-9-_ ]/gi, "").trim() || "document";
      output.save(`${safeName}-edited.pdf`);
      setStatus("Your edited PDF has been downloaded.");
    } catch (error) {
      console.error(error);
      setStatus("The PDF could not be exported. Try a smaller document or refresh and try again.", true);
    } finally {
      setLoading(false);
      downloadButton.disabled = false;
    }
  }

  fileInput.addEventListener("change", (event) => openPdf(event.target.files && event.target.files[0]));
  replaceButton.addEventListener("click", () => {
    const text = replacementText.value.trim();
    if (!text) {
      setStatus("Type the replacement text first.", true);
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
    if (!pageRecords.length) return;
    for (const record of pageRecords) {
      const availableWidth = Math.max(280, pagesEl.clientWidth - 26);
      const displayScale = Math.min(1, availableWidth / record.baseViewport.width);
      const stage = record.canvas.parentElement;
      record.displayScale = displayScale;
      stage.style.width = `${record.baseViewport.width * displayScale}px`;
      stage.style.height = `${record.baseViewport.height * displayScale}px`;
      for (const hit of record.hitButtons) {
        const original = hit.getAttribute("data-rect");
        if (original) {
          const rect = JSON.parse(original);
          hit.style.left = `${rect.x * displayScale}px`;
          hit.style.top = `${rect.y * displayScale}px`;
          hit.style.width = `${Math.max(4, rect.w * displayScale)}px`;
          hit.style.height = `${Math.max(5, rect.h * displayScale)}px`;
        }
      }
    }
  });

  // Keep each selectable text box's PDF-space coordinates for responsive resizing.
  const originalRenderPage = renderPage;
  renderPage = async function patchedRenderPage(pageNumber) {
    await originalRenderPage(pageNumber);
    const record = pageRecords[pageRecords.length - 1];
    for (const hit of record.hitButtons) {
      const itemText = hit.title;
      const pageIndex = pageNumber - 1;
      const matching = record.hitButtons.indexOf(hit);
      const rect = record._hitRects && record._hitRects[matching];
      if (rect) hit.setAttribute("data-rect", JSON.stringify(rect));
    }
  };
})();