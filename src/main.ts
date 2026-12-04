import "@fontsource/noto-sans-kr/400.css";
import "@fontsource/noto-sans-kr/700.css";
import "../design/tokens.css";
import "./styles.css";

import { open, save } from "@tauri-apps/plugin-dialog";
import { getCurrentWebview } from "@tauri-apps/api/webview";

import { busy, confirmBox, h, isModalOpen, modal, toast } from "./dialogs";
import { icon, iconSvg } from "./icons";
import { errText, ipc, type Placement } from "./ipc";
import { clearOverlayEls, duplicateSelected, fitOverlaysToPages, nudgeSelected, removeOverlay, renderOverlays } from "./overlays";
import { applyPreset, loadPresets, presetMenu, suggestFor } from "./presets";
import { rasterize } from "./raster";
import { importSignatureDialog, renderSidebar } from "./sidebar";
import {
  baseName,
  clearHistory,
  dirName,
  emit,
  loadSettings,
  onChange,
  redo,
  refreshSignatures,
  saveSettings,
  selectedOverlay,
  sepOf,
  signatureById,
  state,
  stem,
  undo,
  type DateFormat,
} from "./state";
import { closePdf, currentPage, fitWidth, getZoom, initViewer, loadPdf, onPageChange, onZoom, pages, pdfMatrix, setZoom } from "./viewer";

const $ = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const isMac = navigator.userAgent.includes("Mac");
const MOD = isMac ? "⌘" : "Ctrl";

const DOC_EXT = ["pdf", "docx", "doc", "docm", "rtf", "odt", "xlsx", "xls", "xlsm", "xlsb", "csv", "ods", "pptx", "ppt", "pptm", "odp", "html", "htm", "xhtml", "mht", "mhtml"];
const IMG_EXT = ["png", "jpg", "jpeg"];
const extOf = (p: string) => (p.split(".").pop() ?? "").toLowerCase();

// ---- recent files -----------------------------------------------------------------------

let recent: string[] = [];
async function loadRecent(): Promise<void> {
  recent = ((await ipc.loadStore<string[]>("recent").catch(() => null)) ?? []).filter((x) => typeof x === "string");
}
async function pushRecent(path: string): Promise<void> {
  recent = [path, ...recent.filter((p) => p !== path)].slice(0, 8);
  await ipc.saveStore("recent", recent).catch(() => {});
}

// ---- opening ----------------------------------------------------------------------------

function convertingMessage(path: string): string {
  const ext = extOf(path);
  const app = ["doc", "docx", "docm", "rtf", "odt"].includes(ext)
    ? "Word"
    : ["xls", "xlsx", "xlsm", "xlsb", "csv", "ods"].includes(ext)
      ? "Excel"
      : ["ppt", "pptx", "pptm", "odp"].includes(ext)
        ? "PowerPoint"
        : "";
  if (["html", "htm", "xhtml", "mht", "mhtml"].includes(ext)) return "HTML 문서를 PDF로 바꾸는 중… (Edge·Chrome 사용)";
  return app ? `${app} 문서를 PDF로 바꾸는 중… (처음엔 10~30초 걸릴 수 있습니다)` : "PDF를 여는 중…";
}

async function confirmDiscard(): Promise<boolean> {
  if (!state.dirty || state.overlays.length === 0) return true;
  return confirmBox("저장하지 않은 서명", "놓아 둔 서명·글자를 PDF로 저장하지 않았습니다. 버리고 계속할까요?", "버리고 계속", true);
}

export async function openPath(path: string, keepOverlays = false): Promise<void> {
  if (!keepOverlays && !(await confirmDiscard())) return;
  try {
    const doc = await busy(convertingMessage(path), async () => {
      const d = await ipc.openDocument(path, state.settings.engine);
      const bytes = await ipc.readPdf(d.pdfPath);
      if (!keepOverlays) {
        state.overlays = [];
        state.selected = null;
        clearOverlayEls();
        clearHistory();
      }
      state.pageCount = await loadPdf(bytes);
      return d;
    });
    state.doc = doc;
    let dropped = 0;
    if (keepOverlays) {
      dropped = fitOverlaysToPages();
    } else {
      state.dirty = false;
    }
    hideBanner();
    $("empty").hidden = true;
    fitWidth();
    emit();
    void pushRecent(path);
    if (keepOverlays) {
      toast(dropped > 0 ? `다시 불러왔습니다. 없어진 페이지의 항목 ${dropped}개를 뺐습니다.` : "고친 내용을 다시 불러왔습니다. 서명 위치는 그대로입니다.", {
        kind: "success",
      });
    } else {
      const p = suggestFor(doc.name);
      if (p) {
        showBanner(`이전에 저장한 '${p.name}' 서명 위치가 있습니다. 그대로 놓을까요?`, [
          { label: "적용", primary: true, run: () => void applyPreset(p) },
          { label: "닫기", run: () => {} },
        ]);
      }
    }
  } catch (e) {
    toast(errText(e), { kind: "error" });
    recent = recent.filter((r) => r !== path || !String(e).includes("찾을 수 없"));
    if (!state.doc) renderEmpty();
  }
}

async function openDialog(): Promise<void> {
  const file = await open({
    multiple: false,
    directory: false,
    title: "서명할 문서 열기",
    filters: [
      { name: "문서 (Word, Excel, PowerPoint, HTML, PDF)", extensions: DOC_EXT },
      { name: "모든 파일", extensions: ["*"] },
    ],
  });
  if (typeof file === "string") await openPath(file);
}

async function editOriginal(): Promise<void> {
  if (!state.doc) return;
  try {
    await ipc.openExternal(state.doc.sourcePath);
    showBanner("원본 프로그램에서 고치고 저장(Ctrl+S)한 뒤 '다시 불러오기'를 누르세요. 놓아 둔 서명은 그대로 남습니다.", [
      { label: "다시 불러오기", primary: true, run: () => void reload() },
      { label: "닫기", run: () => {} },
    ]);
  } catch (e) {
    toast(errText(e), { kind: "error" });
  }
}

async function reload(): Promise<void> {
  if (!state.doc) return;
  await openPath(state.doc.sourcePath, true);
}

// ---- export -----------------------------------------------------------------------------

async function exportPdf(): Promise<void> {
  const doc = state.doc;
  if (!doc) return;
  if (state.overlays.length === 0) {
    const go = await confirmBox("서명 없음", "문서에 놓은 서명이 없습니다. 그래도 PDF로 저장할까요?", "그냥 저장");
    if (!go) return;
  }
  const sep = sepOf(doc.sourcePath);
  const dir = dirName(doc.sourcePath);
  const name = `${stem(doc.name)}${state.settings.suffix}.pdf`;
  const out = await save({
    title: "서명한 PDF 저장",
    defaultPath: dir ? `${dir}${sep}${name}` : name,
    filters: [{ name: "PDF", extensions: ["pdf"] }],
  });
  if (!out) return;
  if (out === doc.sourcePath && doc.kind === "pdf") {
    const ok = await confirmBox("원본 덮어쓰기", "원본 PDF에 덮어씁니다. 원본은 남지 않습니다. 계속할까요?", "덮어쓰기", true);
    if (!ok) return;
  }
  try {
    const saved = await busy("PDF를 저장하는 중…", async () => {
      const images: string[] = [];
      const index = new Map<string, number>();
      const placements: Placement[] = [];
      for (const o of state.overlays) {
        if (!pages()[o.page]) continue;
        let key: string;
        let data: string;
        if (o.kind === "signature") {
          const sig = signatureById(o.sigId);
          if (!sig) continue;
          key = `sig:${sig.id}`;
          data = sig.dataUrl;
        } else {
          const r = await rasterize(o);
          key = r.url;
          data = r.url;
        }
        let i = index.get(key);
        if (i === undefined) {
          i = images.length;
          images.push(data);
          index.set(key, i);
        }
        placements.push({ page: o.page, matrix: pdfMatrix(o.page, o), image: i });
      }
      return ipc.exportPdf(doc.pdfPath, out, images, placements);
    });
    state.dirty = false;
    toast(`저장했습니다: ${baseName(saved)}`, {
      kind: "success",
      actions: [
        { label: "열기", run: () => void ipc.openExternal(saved).catch((e) => toast(errText(e), { kind: "error" })) },
        { label: "폴더에서 보기", run: () => void ipc.revealPath(saved).catch((e) => toast(errText(e), { kind: "error" })) },
      ],
    });
    if (state.settings.revealAfterExport) void ipc.revealPath(saved).catch(() => {});
  } catch (e) {
    toast(errText(e), { kind: "error" });
  }
}

// ---- settings ---------------------------------------------------------------------------

async function settingsDialog(): Promise<void> {
  const s = state.settings;
  const info = await ipc.engineInfo().catch(() => null);
  const engine = h("select", { class: "input" });
  for (const [v, label] of [
    ["auto", isMac ? "자동 (LibreOffice → MS Office)" : "자동 (MS Office → LibreOffice)"],
    ["office", "MS Office만"],
    ["libreOffice", "LibreOffice만"],
  ]) {
    const o = h("option", { value: v }, label);
    if (s.engine === v) o.selected = true;
    engine.append(o);
  }
  const suffix = h("input", { type: "text", class: "input", value: s.suffix, spellcheck: "false" });
  const date = h("select", { class: "input" });
  for (const [v, label] of [
    ["dot", "2026. 12. 05."],
    ["dash", "2026-12-05"],
    ["korean", "2026년 12월 5일"],
  ]) {
    const o = h("option", { value: v }, label);
    if (s.dateFormat === v) o.selected = true;
    date.append(o);
  }
  const width = h("input", { type: "number", class: "input num", min: "20", max: "300", value: String(s.sigWidth) });
  const font = h("input", { type: "number", class: "input num", min: "6", max: "40", step: "0.5", value: String(s.fontSize) });
  const reveal = h("input", { type: "checkbox" });
  reveal.checked = s.revealAfterExport;
  const lo = info?.libreoffice ? `LibreOffice: ${info.libreoffice}` : "LibreOffice: 설치되지 않음";
  const br = `HTML 변환 브라우저: ${info?.browser ?? "없음 (Edge·Chrome 필요, 없으면 위 프로그램 사용)"}`;
  const body = h(
    "div",
    { class: "form" },
    h("label", { class: "field" }, h("span", {}, "Word·Excel 변환 프로그램"), engine),
    h("div", { class: "muted small" }, info?.officeHint ?? "", h("br"), lo, h("br"), br),
    h("label", { class: "field" }, h("span", {}, "저장 파일 이름 뒤에 붙일 말"), suffix),
    h("label", { class: "field" }, h("span", {}, "날짜 형식"), date),
    h(
      "div",
      { class: "prop-row" },
      h("label", { class: "field inline" }, h("span", {}, "서명 기본 너비(pt)"), width),
      h("label", { class: "field inline" }, h("span", {}, "글자 기본 크기(pt)"), font),
    ),
    h("label", { class: "check" }, reveal, h("span", {}, "저장한 뒤 폴더 열기")),
  );
  const ok = await modal({
    title: "설정",
    body,
    buttons: [
      { label: "취소", value: false },
      { label: "저장", value: true, primary: true },
    ],
    cancelValue: false,
  });
  if (!ok) return;
  s.engine = engine.value as typeof s.engine;
  s.suffix = suffix.value;
  s.dateFormat = date.value as DateFormat;
  s.sigWidth = Math.min(300, Math.max(20, Number(width.value) || 80));
  s.fontSize = Math.min(40, Math.max(6, Number(font.value) || 11));
  s.revealAfterExport = reveal.checked;
  await saveSettings().catch((e) => toast(errText(e), { kind: "error" }));
}

// ---- banner / empty state / status ------------------------------------------------------

function showBanner(text: string, actions: { label: string; primary?: boolean; run: () => void }[]): void {
  const b = $("banner");
  b.replaceChildren(h("span", { class: "banner-text" }, text));
  for (const a of actions) {
    const btn = h("button", { type: "button", class: `btn small${a.primary ? " primary" : ""}` }, a.label);
    btn.addEventListener("click", () => {
      hideBanner();
      a.run();
    });
    b.append(btn);
  }
  b.hidden = false;
}
function hideBanner(): void {
  $("banner").hidden = true;
}

function renderEmpty(): void {
  const el = $("empty");
  el.hidden = !!state.doc;
  if (state.doc) return;
  const openBtn = h("button", { type: "button", class: "btn primary big" }, icon("open"), "파일 열기");
  openBtn.addEventListener("click", () => void openDialog());
  const card = h(
    "div",
    { class: "empty-card" },
    h("div", { class: "empty-title" }, "메일로 받은 문서를 여기로 끌어 놓으세요"),
    h("div", { class: "empty-sub" }, "Word · Excel · PowerPoint · HTML · PDF → 서명 놓기 → PDF로 저장"),
    openBtn,
  );
  if (recent.length > 0) {
    const list = h("div", { class: "recent" }, h("div", { class: "recent-head" }, "최근 문서"));
    for (const p of recent) {
      const row = h("button", { type: "button", class: "recent-row", title: p });
      row.innerHTML = iconSvg("file");
      row.append(h("span", { class: "recent-name" }, baseName(p)), h("span", { class: "recent-dir" }, dirName(p)));
      row.addEventListener("click", () => void openPath(p));
      list.append(row);
    }
    card.append(list);
  }
  const steps = h(
    "ol",
    { class: "steps" },
    h("li", {}, "왼쪽 ", h("b", {}, "내 서명"), "에 서명 PNG를 한 번 등록 (또는 직접 그리기)"),
    h("li", {}, "문서를 열고 서명·날짜·체크를 끌어다 놓기"),
    h("li", {}, h("b", {}, "PDF로 저장"), ` (${MOD}+S) → 메일에 첨부해 회신`),
  );
  card.append(steps);
  el.replaceChildren(card);
}

function updateChrome(): void {
  const has = !!state.doc;
  for (const id of ["btn-edit", "btn-reload", "btn-presets", "btn-export"]) ($(id) as HTMLButtonElement).disabled = !has;
  const name = $("docname");
  name.replaceChildren();
  if (state.doc) {
    name.append(h("span", { class: "docname-text", title: state.doc.sourcePath }, state.doc.name));
    if (state.dirty) name.append(h("span", { class: "dot", title: "저장하지 않은 변경" }));
    $("st-engine").textContent = state.doc.engine ? `${state.doc.engine}로 변환함` : "";
  } else {
    $("st-engine").textContent = "";
  }
  updatePage(currentPage());
  $("z-val").textContent = `${Math.round(getZoom() * 100)}%`;
  document.title = state.doc ? `${state.doc.name}${state.dirty ? " •" : ""} - dsign` : "dsign - 문서 서명";
}

function updatePage(i: number): void {
  $("st-page").textContent = state.pageCount > 0 ? `${i + 1} / ${state.pageCount} 페이지` : "";
}

// ---- input ------------------------------------------------------------------------------

function inEditable(t: EventTarget | null): boolean {
  return t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement || t instanceof HTMLSelectElement;
}

function onKey(e: KeyboardEvent): void {
  if (isModalOpen()) return;
  const mod = isMac ? e.metaKey : e.ctrlKey;
  const k = e.key.toLowerCase();
  if (mod && k === "o") {
    e.preventDefault();
    void openDialog();
  } else if (mod && k === "s") {
    e.preventDefault();
    void exportPdf();
  } else if (mod && (k === "=" || k === "+")) {
    e.preventDefault();
    setZoom(getZoom() * 1.15);
  } else if (mod && k === "-") {
    e.preventDefault();
    setZoom(getZoom() / 1.15);
  } else if (mod && k === "0") {
    e.preventDefault();
    fitWidth();
  } else if (inEditable(e.target)) {
    return;
  } else if (mod && k === "z") {
    e.preventDefault();
    if (e.shiftKey) redo();
    else undo();
  } else if (mod && k === "y") {
    e.preventDefault();
    redo();
  } else if (mod && k === "d") {
    e.preventDefault();
    duplicateSelected();
  } else if ((e.key === "Delete" || e.key === "Backspace") && state.selected) {
    e.preventDefault();
    removeOverlay(state.selected);
  } else if (e.key === "Escape" && state.selected) {
    state.selected = null;
    emit();
  } else if (e.key.startsWith("Arrow") && selectedOverlay()) {
    e.preventDefault();
    const step = e.shiftKey ? 10 : 1;
    const d = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[e.key];
    if (d) nudgeSelected(d[0], d[1]);
  }
}

async function onDrop(paths: string[]): Promise<void> {
  const doc = paths.find((p) => DOC_EXT.includes(extOf(p)));
  const img = paths.find((p) => IMG_EXT.includes(extOf(p)));
  if (doc) await openPath(doc);
  else if (img) await importSignatureDialog(img);
  else if (paths.length > 0) {
    const hwp = paths.some((p) => ["hwp", "hwpx"].includes(extOf(p)));
    toast(
      hwp
        ? "한글(HWP) 문서는 아직 직접 열 수 없습니다. 한글에서 'PDF로 저장'한 뒤 그 PDF를 여세요."
        : "Word·Excel·PowerPoint·HTML·PDF 파일, 또는 서명 이미지(PNG/JPG)를 놓으세요.",
      { kind: "error" },
    );
  }
}

// ---- start ------------------------------------------------------------------------------

async function main(): Promise<void> {
  const setBtn = (id: string, ic: string, label: string) => {
    const b = $(id);
    b.replaceChildren(icon(ic), h("span", {}, label));
  };
  setBtn("btn-open", "open", "열기");
  setBtn("btn-edit", "edit", "원본 수정");
  setBtn("btn-reload", "reload", "다시 불러오기");
  setBtn("btn-presets", "layout", "서명 위치");
  setBtn("btn-settings", "settings", "설정");
  setBtn("btn-export", "export", "PDF로 저장");
  $("btn-open").title = `파일 열기 (${MOD}+O)`;
  $("btn-export").title = `서명을 넣어 PDF로 저장 (${MOD}+S)`;

  $("btn-open").addEventListener("click", () => void openDialog());
  $("btn-edit").addEventListener("click", () => void editOriginal());
  $("btn-reload").addEventListener("click", () => void reload());
  $("btn-presets").addEventListener("click", () => void presetMenu());
  $("btn-settings").addEventListener("click", () => void settingsDialog());
  $("btn-export").addEventListener("click", () => void exportPdf());
  $("z-in").addEventListener("click", () => setZoom(getZoom() * 1.15));
  $("z-out").addEventListener("click", () => setZoom(getZoom() / 1.15));
  $("z-val").addEventListener("click", () => fitWidth());
  document.addEventListener("dsign:undo", () => undo());
  document.addEventListener("keydown", onKey);
  // Click on empty page space clears the selection.
  $("viewer").addEventListener("pointerdown", (e) => {
    if (!(e.target as HTMLElement).closest(".ov") && state.selected) {
      state.selected = null;
      emit();
    }
  });

  initViewer();
  onZoom(() => {
    renderOverlays();
    $("z-val").textContent = `${Math.round(getZoom() * 100)}%`;
  });
  onPageChange(updatePage);
  onChange(() => {
    renderOverlays();
    renderSidebar();
    updateChrome();
  });

  await Promise.all([
    loadSettings(),
    refreshSignatures().catch(() => {}),
    loadPresets(),
    loadRecent(),
  ]);
  renderSidebar();
  renderEmpty();
  updateChrome();

  // OS file drops (Explorer / Finder / Outlook attachments saved to disk).
  const dz = $("dropzone");
  await getCurrentWebview().onDragDropEvent((ev) => {
    const p = ev.payload;
    if (p.type === "enter" || p.type === "over") dz.hidden = false;
    else if (p.type === "leave") dz.hidden = true;
    else if (p.type === "drop") {
      dz.hidden = true;
      void onDrop(p.paths);
    }
  });

  const first = await ipc.startupFile().catch(() => null);
  if (first) await openPath(first);
}

window.addEventListener("beforeunload", () => void closePdf());
void main();
