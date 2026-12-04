// Overlays on the pages: drawing them, selecting, moving, resizing, adding, removing.
import { cachedRaster, rasterize } from "./raster";
import {
  emit,
  formatDate,
  newId,
  selectedOverlay,
  signatureById,
  snapshot,
  state,
  type Overlay,
  type OverlayKind,
} from "./state";
import { getZoom, pages, visibleCenter, currentPage } from "./viewer";

const MIN_SIZE = 6;
const els = new Map<string, HTMLDivElement>();

function pageSize(i: number): { w: number; h: number } {
  const v = pages()[i];
  return v ? { w: v.base.width, h: v.base.height } : { w: 0, h: 0 };
}

function clampInto(o: Overlay): void {
  const { w, h } = pageSize(o.page);
  o.x = Math.min(Math.max(0, o.x), Math.max(0, w - o.w));
  o.y = Math.min(Math.max(0, o.y), Math.max(0, h - o.h));
}

/** Image shown for an overlay (signature PNG or rasterised text). */
function srcOf(o: Overlay): string | null {
  if (o.kind === "signature") return signatureById(o.sigId)?.dataUrl ?? null;
  return cachedRaster(o)?.url ?? null;
}

/** Re-measure text / check overlays after their content changed (keeps the top-left corner). */
export async function remeasure(o: Overlay): Promise<void> {
  if (o.kind === "signature") return;
  const r = await rasterize(o);
  o.w = r.w;
  o.h = r.h;
  clampInto(o);
}

export function renderOverlays(): void {
  const z = getZoom();
  const seen = new Set<string>();
  for (const o of state.overlays) {
    const view = pages()[o.page];
    if (!view) continue;
    seen.add(o.id);
    let el = els.get(o.id);
    if (!el) {
      el = createEl(o.id);
      els.set(o.id, el);
    }
    if (el.parentElement !== view.layer) view.layer.append(el);
    el.style.left = `${o.x * z}px`;
    el.style.top = `${o.y * z}px`;
    el.style.width = `${o.w * z}px`;
    el.style.height = `${o.h * z}px`;
    el.classList.toggle("sel", o.id === state.selected);
    el.dataset.kind = o.kind;
    const img = el.querySelector("img") as HTMLImageElement;
    const src = srcOf(o);
    if (src && img.getAttribute("src") !== src) img.src = src;
    if (!src && o.kind !== "signature") {
      // Not rasterised yet (e.g. after undo / preset): do it and draw again.
      void rasterize(o).then(() => renderOverlays());
    }
    el.classList.toggle("missing", o.kind === "signature" && !src);
  }
  for (const [id, el] of els) {
    if (!seen.has(id)) {
      el.remove();
      els.delete(id);
    }
  }
}

function createEl(id: string): HTMLDivElement {
  const el = document.createElement("div");
  el.className = "ov";
  el.dataset.id = id;
  el.innerHTML = `<img alt="" draggable="false"><span class="ov-del" title="삭제 (Delete)">×</span><span class="ov-handle" title="크기 조절"></span>`;
  el.addEventListener("pointerdown", (e) => onPointerDown(e, id));
  el.addEventListener("dblclick", () => {
    const o = state.overlays.find((x) => x.id === id);
    if (o && (o.kind === "text" || o.kind === "date")) {
      (document.getElementById("prop-text") as HTMLTextAreaElement | null)?.focus();
    }
  });
  return el;
}

function onPointerDown(e: PointerEvent, id: string): void {
  if (e.button !== 0) return;
  e.stopPropagation();
  const o = state.overlays.find((x) => x.id === id);
  if (!o) return;
  const target = e.target as HTMLElement;
  if (target.classList.contains("ov-del")) {
    removeOverlay(id);
    return;
  }
  if (state.selected !== id) {
    state.selected = id;
    emit();
  }
  const el = e.currentTarget as HTMLElement;
  el.setPointerCapture(e.pointerId);
  const resizing = target.classList.contains("ov-handle");
  const z = getZoom();
  const start = { x: e.clientX, y: e.clientY, ox: o.x, oy: o.y, ow: o.w, oh: o.h, fs: o.fontSize ?? 11 };
  let moved = false;

  const move = (ev: PointerEvent) => {
    const dx = (ev.clientX - start.x) / z;
    const dy = (ev.clientY - start.y) / z;
    if (!moved && Math.abs(dx) + Math.abs(dy) < 1.5 / z) return;
    if (!moved) {
      snapshot();
      moved = true;
    }
    if (resizing) {
      const { w: pw, h: ph } = pageSize(o.page);
      const aspect = start.oh / start.ow;
      // Diagonal drag: follow whichever axis moved more, keep the aspect ratio.
      let nw = Math.max(MIN_SIZE, start.ow + Math.max(dx, dy / aspect));
      nw = Math.min(nw, pw - o.x, (ph - o.y) / aspect);
      if (o.kind === "signature") {
        o.w = nw;
        o.h = nw * aspect;
      } else {
        // Text / check: scale the font; the image size follows from it.
        const fs = Math.max(4, Math.min(96, (start.fs * nw) / start.ow));
        o.fontSize = Math.round(fs * 2) / 2;
        o.w = nw;
        o.h = nw * aspect;
      }
    } else {
      o.x = start.ox + dx;
      o.y = start.oy + dy;
      clampInto(o);
    }
    state.dirty = true;
    renderOverlays();
  };
  const up = () => {
    el.removeEventListener("pointermove", move);
    el.removeEventListener("pointerup", up);
    el.removeEventListener("pointercancel", up);
    if (moved && resizing && o.kind !== "signature") {
      void remeasure(o).then(() => emit());
    } else if (moved) {
      emit();
    }
  };
  el.addEventListener("pointermove", move);
  el.addEventListener("pointerup", up);
  el.addEventListener("pointercancel", up);
}

// ---- operations -------------------------------------------------------------------------

export interface NewOverlay {
  kind: OverlayKind;
  sigId?: string;
}

/**
 * Add an overlay. `at` = page and centre point in page points; default: centre of the
 * visible part of the current page.
 */
export async function addOverlay(spec: NewOverlay, at?: { index: number; x: number; y: number }): Promise<void> {
  if (pages().length === 0) return;
  const page = at?.index ?? currentPage();
  const c = at ?? visibleCenter(page);
  const s = state.settings;
  const o: Overlay = { id: newId(), page, x: 0, y: 0, w: 10, h: 10, kind: spec.kind };
  if (spec.kind === "signature") {
    const sig = signatureById(spec.sigId);
    if (!sig) return;
    o.sigId = sig.id;
    o.w = s.sigWidth;
    o.h = (s.sigWidth * sig.height) / sig.width;
    if (o.h > 120) {
      o.h = 120;
      o.w = (120 * sig.width) / sig.height;
    }
  } else {
    o.fontSize = spec.kind === "check" ? s.fontSize + 3 : s.fontSize;
    o.color = "#111111";
    if (spec.kind === "date") o.text = formatDate(s.dateFormat);
    if (spec.kind === "text") o.text = "텍스트";
    const r = await rasterize(o);
    o.w = r.w;
    o.h = r.h;
  }
  o.x = c.x - o.w / 2;
  o.y = c.y - o.h / 2;
  clampInto(o);
  snapshot();
  state.overlays.push(o);
  state.selected = o.id;
  state.dirty = true;
  emit();
  if (spec.kind === "text") {
    const ta = document.getElementById("prop-text") as HTMLTextAreaElement | null;
    ta?.focus();
    ta?.select();
  }
}

export function removeOverlay(id: string): void {
  snapshot();
  state.overlays = state.overlays.filter((o) => o.id !== id);
  if (state.selected === id) state.selected = null;
  state.dirty = true;
  emit();
}

export function nudgeSelected(dx: number, dy: number): void {
  const o = selectedOverlay();
  if (!o) return;
  snapshot();
  o.x += dx;
  o.y += dy;
  clampInto(o);
  state.dirty = true;
  emit();
}

export function duplicateSelected(): void {
  const o = selectedOverlay();
  if (!o) return;
  snapshot();
  const copy: Overlay = { ...o, id: newId(), x: o.x + 12, y: o.y + 12 };
  clampInto(copy);
  state.overlays.push(copy);
  state.selected = copy.id;
  state.dirty = true;
  emit();
}

/** Same overlay, same place, on every other page (e.g. initials on each page). */
export function copyToAllPages(): number {
  const o = selectedOverlay();
  if (!o) return 0;
  snapshot();
  let n = 0;
  for (const v of pages()) {
    if (v.index === o.page) continue;
    const exists = state.overlays.some(
      (x) => x.page === v.index && x.kind === o.kind && Math.abs(x.x - o.x) < 1 && Math.abs(x.y - o.y) < 1,
    );
    if (exists) continue;
    const copy: Overlay = { ...o, id: newId(), page: v.index };
    clampInto(copy);
    state.overlays.push(copy);
    n++;
  }
  state.dirty = true;
  emit();
  return n;
}

/** After the document was reloaded: drop overlays on pages that no longer exist, refit the rest. */
export function fitOverlaysToPages(): number {
  const count = pages().length;
  const before = state.overlays.length;
  state.overlays = state.overlays.filter((o) => o.page < count);
  for (const o of state.overlays) clampInto(o);
  if (state.selected && !state.overlays.some((o) => o.id === state.selected)) state.selected = null;
  return before - state.overlays.length;
}

export function clearOverlayEls(): void {
  for (const el of els.values()) el.remove();
  els.clear();
}
