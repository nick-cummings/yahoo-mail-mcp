import { workerData, parentPort } from "node:worker_threads";
import { fileURLToPath } from "node:url";
import { createCanvas } from "@napi-rs/canvas";
import { getDocument, VerbosityLevel } from "pdfjs-dist/legacy/build/pdf.mjs";

const { bytes, page, pageLimit = 1, offset, maxCharacters, maxPageCharacters, maxPages, renderPage } = workerData;
const pdfPackage = import.meta.resolve("pdfjs-dist/package.json");
class ExtractionLimit extends Error {}

const MAX_DECODE_PIXELS = 12_000_000;
const MAX_OUTPUT_PIXELS = 2_000_000;
const MAX_OUTPUT_EDGE = 1600;
const MAX_JPEG_BYTES = 1024 * 1024;

// PDF.js can allocate temporary canvases for masks and tiling patterns while
// painting a small page. Bound those native allocations as well as the output.
class BoundedCanvasFactory {
  pixels = 0;
  check(width, height, previous = 0) {
    const size = width * height;
    if (!Number.isSafeInteger(size) || width < 1 || height < 1 ||
        Math.max(width, height) > 16384 || size > MAX_DECODE_PIXELS ||
        this.pixels - previous + size > 20_000_000) {
      throw new ExtractionLimit("This PDF page exceeds the image rendering limits.");
    }
    this.pixels += size - previous;
  }
  create(width, height) {
    this.check(width, height);
    const canvas = createCanvas(width, height);
    return { canvas, context: canvas.getContext("2d") };
  }
  reset({ canvas }, width, height) {
    this.check(width, height, canvas.width * canvas.height);
    // Release the previous surface before assigning dimensions to avoid a large intermediate canvas.
    canvas.width = 1;
    canvas.height = height;
    canvas.width = width;
  }
  getNoAlphaContext(canvas) {
    return canvas.getContext("2d", { alpha: false });
  }
  destroy(entry) {
    this.pixels -= entry.canvas.width * entry.canvas.height;
    entry.canvas.width = entry.canvas.height = 1;
    entry.context = entry.canvas = null;
  }
}

let imageSkipped = false;
if (renderPage) {
  // Some PDF.js decoders report a dropped image as a warning even in strict
  // mode. Suppress raw document diagnostics and decline a misleading blank scan.
  console.warn = console.log = (...args) => {
    if (args.some(arg => typeof arg === "string" &&
        /unable to decode (?:inline )?image|image exceeded maximum allowed size|dependent image isn't ready|image dimensions are missing|ignoring errors during|ignoring xobject/i.test(arg))) {
      imageSkipped = true;
    }
  };
}

async function renderPreview(pdfPage) {
  const size = pdfPage.getViewport({ scale: 1 });
  const scale = Math.min(2, MAX_OUTPUT_EDGE / Math.max(size.width, size.height),
    Math.sqrt(MAX_OUTPUT_PIXELS / (size.width * size.height)));
  const viewport = pdfPage.getViewport({ scale });
  const width = Math.floor(viewport.width), height = Math.floor(viewport.height);
  if (!Number.isSafeInteger(width * height) || width < 1 || height < 1 || width * height > MAX_OUTPUT_PIXELS ||
      Math.max(width, height) > MAX_OUTPUT_EDGE) throw new ExtractionLimit("Unsupported PDF page dimensions.");
  const canvas = createCanvas(width, height);
  await pdfPage.render({ canvas, viewport, background: "white" }).promise;
  if (imageSkipped) throw new ExtractionLimit("This PDF page includes an image that could not be rendered within the limits.");
  for (const quality of [85, 65]) {
    const encoded = canvas.encodeSync("jpeg", quality);
    if (encoded.length <= MAX_JPEG_BYTES) return { mimeType: "image/jpeg", data: encoded.toString("base64") };
  }
  throw new ExtractionLimit("The rendered PDF page exceeds the 1 MiB image limit.");
}

async function readPage(pdfPage, offset, budget) {
  const reader = pdfPage.streamTextContent().getReader();
  const parts = [];
  let characters = 0, items = 0, previous;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    for (const item of value.items) {
      if (typeof item.str !== "string") continue;
      // PDF producers can position a new table cell without an explicit whitespace
      // glyph. Preserve that gap and the line endings reported by PDF.js.
      let separator = "";
      if (previous && !previous.hasEOL && previous.str && item.str &&
          !/\s$/u.test(previous.str) && !/^\s/u.test(item.str)) {
        const gap = item.transform[4] - (previous.transform[4] + previous.width);
        if (gap > Math.max(1, item.height * 0.12)) separator = " ";
      }
      const cleaned = item.str.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/gu, "");
      const text = separator + cleaned + (item.hasEOL ? "\n" : "");
      characters += Array.from(text).length;
      if (characters > maxPageCharacters || ++items > 50000) {
        throw new ExtractionLimit("This PDF page exceeds the text extraction limit.");
      }
      parts.push(text);
      previous = item;
    }
  }
  const content = Array.from(parts.join("").trim());
  if (offset > content.length) throw new ExtractionLimit("Requested offset is outside the PDF page text.");
  const end = Math.min(content.length, offset + budget);
  const nextOffset = end < content.length ? end : null;
  const output = {
    text: content.slice(offset, end).join(""), status: content.length ? "text" : "no_text",
  };
  if (renderPage) output.pageImage = await renderPreview(pdfPage);
  else if (!content.length) output.renderHint = "Set renderPage to true on this page to read a scanned image.";
  return { output, nextOffset, returnedCharacters: end - offset };
}

async function readDocument() {
  // Only buffer data enters the parser. Character maps and standard fonts come
  // from the same pinned local package. No document links or actions are opened.
  const task = getDocument({
    data: bytes, verbosity: renderPage ? VerbosityLevel.WARNINGS : VerbosityLevel.ERRORS,
    CanvasFactory: BoundedCanvasFactory, maxImageSize: MAX_DECODE_PIXELS, canvasMaxAreaInBytes: MAX_DECODE_PIXELS * 4,
    // Strict mode in PDF.js can return a blank operator list when a draw operation fails.
    // Rendering in recovery mode exposes skip diagnostics that we reject explicitly.
    stopAtErrors: !renderPage, enableXfa: false, disableFontFace: true,
    useWorkerFetch: false, useWasm: false, isOffscreenCanvasSupported: false, useSystemFonts: false,
    cMapUrl: fileURLToPath(new URL("./cmaps/", pdfPackage)), cMapPacked: true,
    wasmUrl: fileURLToPath(new URL("./wasm/", pdfPackage)),
    standardFontDataUrl: fileURLToPath(new URL("./standard_fonts/", pdfPackage)),
  });
  try {
    const document = await task.promise;
    if (document.numPages > maxPages) throw new ExtractionLimit("This PDF exceeds the 250-page limit.");
    if (page > document.numPages) throw new ExtractionLimit("Requested page is outside the PDF.");
    const pages = [];
    let budget = maxCharacters, nextPage = null, nextOffset = null;
    const lastPage = Math.min(document.numPages, page + pageLimit - 1);
    for (let number = page; number <= lastPage; number++) {
      const pdfPage = await document.getPage(number);
      const result = await readPage(pdfPage, number === page ? offset : 0, budget);
      pdfPage.cleanup();
      pages.push({ page: number, ...result.output });
      budget -= result.returnedCharacters;
      nextOffset = result.nextOffset;
      if (nextOffset !== null) {
        nextPage = pageLimit === 1 ? null : number;
        break;
      }
      nextPage = number < document.numPages ? number + 1 : null;
      if (!budget) break;
    }
    const content = pageLimit === 1 ? pages[0] : { pages };
    return { ...content, pageCount: document.numPages, nextPage, nextOffset };
  } finally {
    await task.destroy();
  }
}

try {
  const result = await readDocument();
  parentPort.postMessage({ result });
} catch (error) {
  // PDF parser exceptions can contain text taken directly from the private file.
  const message = error instanceof ExtractionLimit ? error.message :
    /image exceeded maximum allowed size/i.test(String(error?.message)) ? "This PDF page exceeds the image decoding limit." :
    error?.name === "PasswordException" ? "This PDF is encrypted and requires a password." :
    "The PDF is malformed or uses an unsupported document feature.";
  parentPort.postMessage({ error: message });
}
