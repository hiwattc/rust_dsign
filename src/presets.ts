// Layout presets: remember where signatures / dates go on a recurring form
// (e.g. the monthly IT inspection report) and put them back with one click.
import { confirmBox, h, modal, promptBox, toast } from "./dialogs";
import { errText, ipc } from "./ipc";
import { rasterize } from "./raster";
import { emit, formatDate, newId, snapshot, state, stem, type Overlay } from "./state";
import { pages } from "./viewer";

export interface Preset {
  id: string;
  name: string;
  /** Normalised file name used to suggest the preset (see `presetKey`). */
  key: string;
  updated: string;
  overlays: Omit<Overlay, "id">[];
}

let presets: Preset[] = [];

export async function loadPresets(): Promise<void> {
  try {
    presets = (await ipc.loadStore<Preset[]>("presets")) ?? [];
  } catch {
    presets = [];
  }
}

async function persist(): Promise<void> {
  await ipc.saveStore("presets", presets);
}

export function allPresets(): Preset[] {
  return presets;
}

/**
 * File name without the parts that change every time: extension, numbers (dates,
 * versions), brackets and separators. "2026년 11월_IT정기점검(본사) v2.docx" and
 * "2026년 12월_IT정기점검(본사) v3.xlsx" give the same key.
 */
export function presetKey(fileName: string): string {
  return stem(fileName)
    .toLowerCase()
    .replace(/\d+/g, " ")
    .replace(/(^|\s)(년|월|일|주|차|회|분기|반기|ver|v|rev|r)(?=\s|$)/g, " ")
    .replace(/[\s_\-.,()[\]{}~·]+/g, " ")
    .replace(/(^|\s)(년|월|일|주|차|회|분기|반기|ver|v|rev|r)(?=\s|$)/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function suggestFor(fileName: string): Preset | undefined {
  const key = presetKey(fileName);
  if (!key) return undefined;
  return presets
    .filter((p) => p.key === key)
    .sort((a, b) => b.updated.localeCompare(a.updated))[0];
}

export async function saveCurrentAsPreset(): Promise<void> {
  if (!state.doc) return;
  if (state.overlays.length === 0) {
    toast("저장할 서명·텍스트가 없습니다. 먼저 문서에 배치하세요.");
    return;
  }
  const key = presetKey(state.doc.name);
  const existing = presets.find((p) => p.key === key);
  const name = await promptBox(
    "서명 위치 저장",
    "이름 (다음에 이름이 비슷한 문서를 열면 이 위치를 제안합니다)",
    existing?.name ?? (stem(state.doc.name).replace(/\d+/g, "").replace(/\s+/g, " ").trim() || "내 배치"),
    "저장",
  );
  if (!name) return;
  const overlays = state.overlays.map(({ id: _id, ...rest }) => rest);
  const target = presets.find((p) => p.name === name) ?? existing;
  if (target && target.name === name) {
    target.overlays = overlays;
    target.key = key;
    target.updated = new Date().toISOString();
  } else {
    presets.push({ id: newId(), name, key, updated: new Date().toISOString(), overlays });
  }
  try {
    await persist();
    toast(`'${name}' 위치를 저장했습니다.`, { kind: "success" });
  } catch (e) {
    toast(errText(e), { kind: "error" });
  }
}

/** Replace the current overlays with the preset's (undo brings the old ones back). */
export async function applyPreset(p: Preset): Promise<void> {
  const count = pages().length;
  const fallbackSig = state.signatures[0]?.id;
  const out: Overlay[] = [];
  let skipped = 0;
  for (const src of p.overlays) {
    if (src.page >= count) {
      skipped++;
      continue;
    }
    const o: Overlay = { ...src, id: newId() };
    if (o.kind === "signature" && !state.signatures.some((s) => s.id === o.sigId)) {
      if (!fallbackSig) {
        skipped++;
        continue;
      }
      o.sigId = fallbackSig;
    }
    if (o.kind === "date") {
      o.text = formatDate(state.settings.dateFormat);
      const r = await rasterize(o);
      o.w = r.w;
      o.h = r.h;
    }
    const v = pages()[o.page];
    o.x = Math.min(Math.max(0, o.x), Math.max(0, v.base.width - o.w));
    o.y = Math.min(Math.max(0, o.y), Math.max(0, v.base.height - o.h));
    out.push(o);
  }
  snapshot();
  state.overlays = out;
  state.selected = null;
  state.dirty = true;
  emit();
  toast(
    skipped > 0
      ? `'${p.name}' 위치를 적용했습니다. (${skipped}개는 페이지·서명이 없어 건너뜀)`
      : `'${p.name}' 위치를 적용했습니다. 날짜는 오늘로 바뀌었습니다.`,
    { kind: "success", actions: [{ label: "되돌리기", run: () => document.dispatchEvent(new CustomEvent("dsign:undo")) }] },
  );
}

export async function deletePreset(p: Preset): Promise<void> {
  if (!(await confirmBox("배치 삭제", `'${p.name}' 배치를 삭제할까요?`, "삭제", true))) return;
  presets = presets.filter((x) => x.id !== p.id);
  await persist();
}

/** Toolbar menu: save / apply / delete. */
export async function presetMenu(): Promise<void> {
  const list = h("div", { class: "preset-list" });
  const render = () => {
    list.replaceChildren();
    if (presets.length === 0) {
      list.append(h("div", { class: "muted" }, "저장된 배치가 없습니다. 서명을 놓은 뒤 '현재 위치 저장'을 누르세요."));
      return;
    }
    const current = state.doc ? presetKey(state.doc.name) : "";
    for (const p of [...presets].sort((a, b) => b.updated.localeCompare(a.updated))) {
      const apply = h("button", { type: "button", class: "btn small primary" }, "적용");
      const del = h("button", { type: "button", class: "btn small ghost danger-text" }, "삭제");
      const sigs = p.overlays.filter((o) => o.kind === "signature").length;
      const others = p.overlays.length - sigs;
      const meta = `서명 ${sigs}개${others ? ` · 텍스트/날짜/체크 ${others}개` : ""} · ${p.updated.slice(0, 10)}`;
      const row = h(
        "div",
        { class: `preset-row${p.key === current ? " match" : ""}` },
        h("div", { class: "preset-info" }, h("div", { class: "preset-name" }, p.name), h("div", { class: "preset-meta" }, meta)),
        apply,
        del,
      );
      apply.addEventListener("click", () => {
        document.querySelector<HTMLButtonElement>(".modal-foot .btn")?.click();
        void applyPreset(p);
      });
      del.addEventListener("click", async () => {
        await deletePreset(p);
        render();
      });
      list.append(row);
    }
  };
  render();
  const r = await modal({
    title: "서명 위치 (배치)",
    body: h(
      "div",
      {},
      h("p", { class: "muted" }, "매달 같은 양식의 문서라면 서명·날짜 위치를 저장해 두고 다시 쓸 수 있습니다."),
      list,
    ),
    wide: true,
    buttons: [
      { label: "닫기", value: "close" },
      { label: "현재 위치 저장…", value: "save", primary: true },
    ],
    cancelValue: "close",
  });
  if (r === "save") await saveCurrentAsPreset();
}
