// PDF pages rendered with pdf.js (legacy build: also runs on older WebView2 in closed networks).
import * as pdfjs from "pdfjs-dist/legacy/build/pdf.mjs";
import type { PDFDocumentLoadingTask, PDFDocumentProxy, PDFPageProxy, PageViewport, RenderTask } from "pdfjs-dist/legacy/build/pdf.mjs";
import workerUrl from "pdfjs-dist/legacy/build/pdf.worker.min.mjs?url";

pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;

const asset = (p: string) => new URL(`/pdfjs/${p}/`, location.href).href;

export interface PageView {
  index: number;
  page: PDFPageProxy;
  /** Viewport at scale 1: overlay coordinates live in this space. */
  base: PageViewport;
  el: HTMLDivElement;
  canvas: HTMLCanvasElement;
  layer: HTMLDivElement;
  renderedZoom: number;
  pendingZoom: number;
  task: RenderTask | null;
}

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 4;

let pdf: PDFDocumentProxy | null = null;
let loading: PDFDocumentLoadingTask | null = null;
let views: PageView[] = [];
let zoom = 1;
const visible = new Set<number>();
let observer: IntersectionObserver | null = null;
let zoomListeners: (() => void)[] = [];
let pageListeners: ((i: number) => void)[] = [];

const pagesEl = () => document.getElementById("pages") as HTMLDivElement;
const scroller = () => document.getElementById("viewer") as HTMLElement;

export function pages(): PageView[] {
  return views;
}
export function getZoom(): number {
  return zoom;
}
export function onZoom(fn: () => void): void {
  zoomListeners.push(fn);
}
export function onPageChange(fn: (i: number) => void): void {
  pageListeners.push(fn);
}

export async function closePdf(): Promise<void> {
  observer?.disconnect();
  observer = null;
  for (const v of views) v.task?.cancel();
  views = [];
  visible.clear();
  pagesEl().replaceChildren();
  pdf = null;
  if (loading) {
    const t = loading;
    loading = null;
    await t.destroy().catch(() => {});
  }
}

export async function loadPdf(data: ArrayBuffer): Promise<number> {
  await closePdf();
  const task = pdfjs.getDocument({
    data: new Uint8Array(data),
    cMapUrl: asset("cmaps"),
    cMapPacked: true,
    standardFontDataUrl: asset("standard_fonts"),
    wasmUrl: asset("wasm"),
    iccUrl: asset("iccs"),
  });
  loading = task;
  pdf = await task.promise;
  const host = pagesEl();
  observer = new IntersectionObserver(onIntersect, { root: scroller(), rootMargin: "600px 0px" });
  for (let i = 0; i < pdf.numPages; i++) {
    const page = await pdf.getPage(i + 1);
    const base = page.getViewport({ scale: 1 });
    const el = document.createElement("div");
    el.className = "page";
    el.dataset.index = String(i);
    const canvas = document.createElement("canvas");
    const layer = document.createElement("div");
    layer.className = "layer";
    el.append(canvas, layer);
    host.append(el);
    const v: PageView = { index: i, page, base, el, canvas, layer, renderedZoom: 0, pendingZoom: 0, task: null };
    views.push(v);
    sizePage(v);
    observer.observe(el);
  }
  return pdf.numPages;
}

function sizePage(v: PageView): void {
  v.el.style.width = `${Math.round(v.base.width * zoom)}px`;
  v.el.style.height = `${Math.round(v.base.height * zoom)}px`;
}

function onIntersect(entries: IntersectionObserverEntry[]): void {
  for (const e of entries) {
    const i = Number((e.target as HTMLElement).dataset.index);
    if (e.isIntersecting) {
      visible.add(i);
      void render(views[i]);
    } else {
      visible.delete(i);
    }
  }
}

async function render(v: PageView | undefined): Promise<void> {
  if (!v || v.renderedZoom === zoom || (v.task && v.pendingZoom === zoom)) return;
  v.task?.cancel();
  const target = zoom;
  v.pendingZoom = target;
  const dpr = Math.min(window.devicePixelRatio || 1, 3);
  const vp = v.page.getViewport({ scale: target * dpr });
  // Render into a fresh canvas and swap, so the old picture stays until the new one is ready.
  const canvas = document.createElement("canvas");
  canvas.width = Math.floor(vp.width);
  canvas.height = Math.floor(vp.height);
  const task = v.page.render({ canvas, viewport: vp });
  v.task = task;
  try {
    await task.promise;
  } catch {
    return; // cancelled
  }
  if (v.task !== task) return;
  v.task = null;
  v.canvas.replaceWith(canvas);
  v.canvas = canvas;
  v.renderedZoom = target;
}

let rerenderTimer = 0;
export function setZoom(z: number, anchor?: { x: number; y: number }): void {
  const nz = Math.min(MAX_ZOOM, Math.max(MIN_ZOOM, Math.round(z * 100) / 100));
  if (nz === zoom || views.length === 0) {
    zoom = nz;
    zoomListeners.forEach((f) => f());
    return;
  }
  const sc = scroller();
  const ax = anchor?.x ?? sc.clientWidth / 2;
  const ay = anchor?.y ?? sc.clientHeight / 2;
  const ratio = nz / zoom;
  const left = (sc.scrollLeft + ax) * ratio - ax;
  const top = (sc.scrollTop + ay) * ratio - ay;
  zoom = nz;
  for (const v of views) sizePage(v);
  sc.scrollLeft = left;
  sc.scrollTop = top;
  zoomListeners.forEach((f) => f());
  window.clearTimeout(rerenderTimer);
  rerenderTimer = window.setTimeout(() => {
    for (const i of visible) void render(views[i]);
  }, 120);
}

export function fitWidth(): void {
  if (views.length === 0) return;
  const avail = scroller().clientWidth - 64;
  const widest = Math.max(...views.map((v) => v.base.width));
  setZoom(Math.min(2, avail / widest));
}

/** The page closest to the middle of the viewer. */
export function currentPage(): number {
  if (views.length === 0) return 0;
  const sc = scroller();
  const mid = sc.getBoundingClientRect().top + sc.clientHeight / 2;
  let best = 0;
  let bestDist = Infinity;
  for (const v of views) {
    const r = v.el.getBoundingClientRect();
    const d = mid < r.top ? r.top - mid : mid > r.bottom ? mid - r.bottom : 0;
    if (d < bestDist) {
      bestDist = d;
      best = v.index;
    }
  }
  return best;
}

/** Centre of the visible part of a page, in page points. */
export function visibleCenter(i: number): { x: number; y: number } {
  const v = views[i];
  const r = v.el.getBoundingClientRect();
  const s = scroller().getBoundingClientRect();
  const top = Math.max(r.top, s.top);
  const bottom = Math.min(r.bottom, s.bottom);
  const left = Math.max(r.left, s.left);
  const right = Math.min(r.right, s.right);
  const cx = (bottom > top ? (left + right) / 2 : r.left + r.width / 2) - r.left;
  const cy = (bottom > top ? (top + bottom) / 2 : r.top + r.height / 2) - r.top;
  return { x: cx / zoom, y: cy / zoom };
}

export function scrollToPage(i: number): void {
  views[i]?.el.scrollIntoView({ block: "start", behavior: "smooth" });
}

/** Page under a screen point, and the point in page points. */
export function hitPage(clientX: number, clientY: number): { index: number; x: number; y: number } | null {
  for (const v of views) {
    const r = v.el.getBoundingClientRect();
    if (clientX >= r.left && clientX <= r.right && clientY >= r.top && clientY <= r.bottom) {
      return { index: v.index, x: (clientX - r.left) / zoom, y: (clientY - r.top) / zoom };
    }
  }
  return null;
}

/**
 * PDF `cm` operands that map an image (unit square, origin bottom-left) onto the
 * overlay rectangle. pdf.js' viewport knows the page box offset and /Rotate.
 */
export function pdfMatrix(page: number, r: { x: number; y: number; w: number; h: number }): number[] {
  const vp = views[page].base;
  const [x0, y0] = vp.convertToPdfPoint(r.x, r.y + r.h);
  const [x1, y1] = vp.convertToPdfPoint(r.x + r.w, r.y + r.h);
  const [x2, y2] = vp.convertToPdfPoint(r.x, r.y);
  return [x1 - x0, y1 - y0, x2 - x0, y2 - y0, x0, y0];
}

export function initViewer(): void {
  const sc = scroller();
  let raf = 0;
  sc.addEventListener("scroll", () => {
    cancelAnimationFrame(raf);
    raf = requestAnimationFrame(() => {
      const i = currentPage();
      pageListeners.forEach((f) => f(i));
    });
  });
  // Ctrl/Cmd + wheel (and trackpad pinch) zooms around the pointer.
  sc.addEventListener(
    "wheel",
    (e) => {
      if (!(e.ctrlKey || e.metaKey) || views.length === 0) return;
      e.preventDefault();
      const r = sc.getBoundingClientRect();
      setZoom(zoom * Math.exp(-e.deltaY * 0.0025), { x: e.clientX - r.left, y: e.clientY - r.top });
    },
    { passive: false },
  );
  window.addEventListener("resize", () => {
    for (const i of visible) void render(views[i]);
  });
}
