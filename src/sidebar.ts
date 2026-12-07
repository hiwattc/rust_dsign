// Left panel: my signatures, tools (text / date / check), properties of the selection.
import { open } from "@tauri-apps/plugin-dialog";

import { busy, confirmBox, h, modal, promptBox, signaturePad, toast } from "./dialogs";
import { icon } from "./icons";
import { errText, ipc } from "./ipc";
import { addOverlay, copyToAllPages, remeasure, removeOverlay, type NewOverlay } from "./overlays";
import { baseName, emit, INKS, refreshSignatures, selectedOverlay, snapshot, state, stem } from "./state";
import { getZoom, hitPage, pages } from "./viewer";

const root = () => document.getElementById("sidebar") as HTMLElement;

let sigKey = "";

export function renderSidebar(): void {
  const el = root();
  if (!el.firstChild) {
    el.append(
      h("div", { id: "sb-sigs" }),
      h("div", { id: "sb-tools" }, toolsSection()),
      h("div", { id: "sb-props" }),
      helpSection(),
    );
  }
  const sigs = document.getElementById("sb-sigs") as HTMLElement;
  const key = state.signatures.map((s) => `${s.id}:${s.name}`).join("|");
  if (key !== sigKey || !sigs.firstChild) {
    sigKey = key;
    sigs.replaceChildren(signaturesSection());
  }
  // Keep typing in the properties undisturbed: rebuild only when the selection changed.
  const props = document.getElementById("sb-props") as HTMLElement;
  const sel = selectedOverlay();
  const propsKey = sel ? `${sel.id}|${sel.kind}|${state.signatures.length}` : "";
  if (props.dataset.key === propsKey && props.contains(document.activeElement)) {
    updatePropsValues();
    return;
  }
  props.dataset.key = propsKey;
  props.replaceChildren(propsSection());
}

// ---- signatures -------------------------------------------------------------------------

function signaturesSection(): HTMLElement {
  const sec = h("section", { class: "sec" });
  const addImg = h("button", { type: "button", class: "btn small", title: "PNG/JPG 서명 이미지를 등록합니다" }, icon("image"), "이미지");
  const draw = h("button", { type: "button", class: "btn small", title: "마우스나 펜으로 직접 서명합니다" }, icon("pen"), "그리기");
  addImg.addEventListener("click", () => void importSignatureDialog());
  draw.addEventListener("click", () => void drawSignature());
  sec.append(h("div", { class: "sec-head" }, h("span", {}, "내 서명"), h("span", { class: "sec-actions" }, addImg, draw)));

  if (state.signatures.length === 0) {
    sec.append(
      h(
        "div",
        { class: "sig-empty" },
        "서명 이미지(PNG)를 등록하거나 직접 그려 두세요. 한 번 등록하면 계속 쓸 수 있습니다.",
      ),
    );
    return sec;
  }
  const list = h("div", { class: "sig-list" });
  for (const s of state.signatures) {
    const img = h("img", { src: s.dataUrl, alt: s.name, draggable: "false" });
    const name = h("div", { class: "sig-name", title: s.name }, s.name);
    const ren = h("button", { type: "button", class: "icon-btn", title: "이름 바꾸기" }, icon("edit"));
    const del = h("button", { type: "button", class: "icon-btn", title: "삭제" }, icon("trash"));
    const card = h(
      "div",
      { class: "sig-card", title: "클릭: 보고 있는 페이지 가운데에 놓기 · 끌기: 원하는 위치에 놓기" },
      h("div", { class: "sig-thumb" }, img),
      h("div", { class: "sig-row" }, name, ren, del),
    );
    ren.addEventListener("pointerdown", (e) => e.stopPropagation());
    del.addEventListener("pointerdown", (e) => e.stopPropagation());
    ren.addEventListener("click", async () => {
      const n = await promptBox("서명 이름 바꾸기", "이름", s.name);
      if (!n) return;
      await ipc.renameSignature(s.id, n).catch((e) => toast(errText(e), { kind: "error" }));
      await refreshSignatures();
      emit();
    });
    del.addEventListener("click", async () => {
      if (!(await confirmBox("서명 삭제", `'${s.name}' 서명을 삭제할까요? 이미 문서에 놓은 것도 사라집니다.`, "삭제", true))) return;
      await ipc.deleteSignature(s.id).catch((e) => toast(errText(e), { kind: "error" }));
      await refreshSignatures();
      state.overlays = state.overlays.filter((o) => o.kind !== "signature" || o.sigId !== s.id);
      emit();
    });
    dragToPlace(card, { kind: "signature", sigId: s.id }, s.dataUrl);
    list.append(card);
  }
  sec.append(list);
  return sec;
}

export async function importSignatureDialog(path?: string): Promise<void> {
  const file =
    path ??
    (await open({
      multiple: false,
      directory: false,
      title: "서명 이미지 선택",
      filters: [{ name: "이미지", extensions: ["png", "jpg", "jpeg"] }],
    }));
  if (typeof file !== "string") return;
  const name = h("input", { type: "text", class: "input", value: stem(baseName(file)), spellcheck: "false" });
  const clean = h("input", { type: "checkbox" });
  clean.checked = true;
  const body = h(
    "div",
    { class: "form" },
    h("label", { class: "field" }, h("span", {}, "이름"), name),
    h(
      "label",
      { class: "check" },
      clean,
      h("span", {}, "흰 배경을 투명하게 하고 여백 자르기 ", h("small", { class: "muted" }, "(스캔·사진한 서명에 권장)")),
    ),
  );
  const ok = await modal({
    title: "서명 이미지 등록",
    body,
    buttons: [
      { label: "취소", value: false },
      { label: "등록", value: true, primary: true },
    ],
    cancelValue: false,
    initialFocus: name,
  });
  if (!ok) return;
  try {
    await busy("서명 이미지를 정리하는 중…", () => ipc.importSignature(file, name.value.trim() || "서명", clean.checked));
    await refreshSignatures();
    emit();
    toast("서명을 등록했습니다. 클릭하거나 문서로 끌어 놓으세요.", { kind: "success" });
  } catch (e) {
    toast(errText(e), { kind: "error" });
  }
}

async function drawSignature(): Promise<void> {
  const r = await signaturePad();
  if (!r) return;
  try {
    await ipc.saveDrawnSignature(r.png, r.name);
    await refreshSignatures();
    emit();
    toast("서명을 저장했습니다.", { kind: "success" });
  } catch (e) {
    toast(errText(e), { kind: "error" });
  }
}

// ---- tools ------------------------------------------------------------------------------

function toolsSection(): HTMLElement {
  const sec = h("section", { class: "sec" }, h("div", { class: "sec-head" }, h("span", {}, "추가")));
  const grid = h("div", { class: "tools" });
  const tools: [NewOverlay["kind"], string, string, string][] = [
    ["text", "text", "텍스트", "글자 입력 (이름, 점검 결과, 비고 등)"],
    ["date", "calendar", "오늘 날짜", "오늘 날짜 (형식은 설정에서)"],
    ["check", "check", "체크 ✓", "체크 표시"],
  ];
  for (const [kind, ic, label, title] of tools) {
    const b = h("button", { type: "button", class: "tool", title }, icon(ic), h("span", {}, label));
    dragToPlace(b, { kind });
    grid.append(b);
  }
  sec.append(grid);
  return sec;
}

/**
 * Click = add at the centre of the page in view; drag = drop where the pointer is.
 * (Pointer events rather than HTML5 drag & drop: the window takes OS file drops.)
 */
function dragToPlace(el: HTMLElement, spec: NewOverlay, ghostSrc?: string): void {
  el.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    if (pages().length === 0) {
      toast("먼저 문서를 여세요.");
      return;
    }
    e.preventDefault();
    const sx = e.clientX;
    const sy = e.clientY;
    let ghost: HTMLElement | null = null;
    const move = (ev: PointerEvent) => {
      if (!ghost && Math.hypot(ev.clientX - sx, ev.clientY - sy) < 5) return;
      if (!ghost) {
        ghost = h("div", { class: "drag-ghost" });
        if (ghostSrc) {
          const sig = state.signatures.find((s) => s.id === spec.sigId);
          const w = state.settings.sigWidth * getZoom();
          ghost.style.width = `${w}px`;
          ghost.style.height = sig ? `${(w * sig.height) / sig.width}px` : "auto";
          ghost.append(h("img", { src: ghostSrc, alt: "" }));
        } else {
          ghost.classList.add("label");
          ghost.textContent = el.textContent ?? "";
        }
        document.body.append(ghost);
      }
      ghost.style.left = `${ev.clientX}px`;
      ghost.style.top = `${ev.clientY}px`;
      const over = hitPage(ev.clientX, ev.clientY);
      ghost.classList.toggle("off", !over);
    };
    const up = (ev: PointerEvent) => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      if (ghost) {
        ghost.remove();
        const at = hitPage(ev.clientX, ev.clientY);
        if (at) void addOverlay(spec, at);
      } else {
        void addOverlay(spec);
      }
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  });
}

// ---- properties -------------------------------------------------------------------------

function propsSection(): HTMLElement {
  const o = selectedOverlay();
  const sec = h("section", { class: "sec props" });
  if (!o) {
    sec.append(
      h("div", { class: "sec-head" }, h("span", {}, "선택한 항목")),
      h("div", { class: "muted small" }, "문서 위의 서명·글자를 누르면 여기서 고칠 수 있습니다."),
    );
    return sec;
  }
  const labels = { signature: "서명", text: "텍스트", date: "날짜", check: "체크" };
  sec.append(h("div", { class: "sec-head" }, h("span", {}, `선택한 항목 · ${labels[o.kind]}`)));

  if (o.kind === "text" || o.kind === "date") {
    const ta = h("textarea", { id: "prop-text", class: "input", rows: "3", spellcheck: "false" });
    ta.value = o.text ?? "";
    let snap = false;
    ta.addEventListener("input", async () => {
      if (!snap) {
        snapshot();
        snap = true;
      }
      o.text = ta.value;
      state.dirty = true;
      await remeasure(o);
      emit();
    });
    ta.addEventListener("blur", () => (snap = false));
    sec.append(h("label", { class: "field" }, h("span", {}, "내용 (Enter로 줄바꿈)"), ta));
  }

  if (o.kind !== "signature") {
    const size = h("input", { id: "prop-size", type: "number", class: "input num", min: "4", max: "96", step: "0.5" });
    size.value = String(o.fontSize ?? 11);
    size.addEventListener("change", async () => {
      const v = Number(size.value);
      if (!Number.isFinite(v) || v < 4 || v > 96) return;
      snapshot();
      o.fontSize = v;
      state.dirty = true;
      await remeasure(o);
      emit();
    });
    const inks = h("div", { class: "seg" });
    for (const ink of INKS) {
      const b = h("button", { type: "button", class: (o.color ?? "#111111") === ink.value ? "on" : "", title: ink.label });
      b.append(h("i", { class: "swatch", style: `background:${ink.value}` }), ink.label);
      b.addEventListener("click", async () => {
        snapshot();
        o.color = ink.value;
        state.dirty = true;
        await remeasure(o);
        emit();
      });
      inks.append(b);
    }
    const row = h("div", { class: "prop-row" }, h("label", { class: "field inline" }, h("span", {}, "크기(pt)"), size));
    if (o.kind !== "check") {
      const bold = h("input", { type: "checkbox" });
      bold.checked = !!o.bold;
      bold.addEventListener("change", async () => {
        snapshot();
        o.bold = bold.checked;
        state.dirty = true;
        await remeasure(o);
        emit();
      });
      row.append(h("label", { class: "check" }, bold, h("span", {}, "굵게")));
    }
    sec.append(row, h("div", { class: "field" }, h("span", {}, "색"), inks));
  } else {
    const sel = h("select", { class: "input" });
    for (const s of state.signatures) {
      const opt = h("option", { value: s.id }, s.name);
      if (s.id === o.sigId) opt.selected = true;
      sel.append(opt);
    }
    sel.addEventListener("change", () => {
      const s = state.signatures.find((x) => x.id === sel.value);
      if (!s) return;
      snapshot();
      o.sigId = s.id;
      o.h = (o.w * s.height) / s.width;
      state.dirty = true;
      emit();
    });
    const width = h("input", { id: "prop-width", type: "number", class: "input num", min: "10", max: "500", step: "1" });
    width.value = String(Math.round(o.w));
    width.addEventListener("change", () => {
      const v = Number(width.value);
      if (!Number.isFinite(v) || v < 6) return;
      snapshot();
      const ratio = o.h / o.w;
      o.w = v;
      o.h = v * ratio;
      state.dirty = true;
      emit();
    });
    sec.append(
      h("label", { class: "field" }, h("span", {}, "서명"), sel),
      h(
        "div",
        { class: "prop-row" },
        h("label", { class: "field inline" }, h("span", {}, "너비(pt)"), width),
        h("span", { class: "muted small" }, `≈ ${((o.w * 25.4) / 72).toFixed(0)}mm`),
      ),
    );
  }

  const actions = h("div", { class: "prop-actions" });
  if (pages().length > 1) {
    const all = h("button", { type: "button", class: "btn small", title: "다른 모든 페이지의 같은 위치에 복사합니다 (간인 등)" }, "모든 페이지에 복사");
    all.addEventListener("click", () => {
      const n = copyToAllPages();
      toast(n > 0 ? `${n}개 페이지에 복사했습니다.` : "복사할 페이지가 없습니다.");
    });
    actions.append(all);
  }
  const del = h("button", { type: "button", class: "btn small danger" }, "삭제");
  del.addEventListener("click", () => removeOverlay(o.id));
  actions.append(del);
  sec.append(actions, h("div", { class: "muted small" }, `${o.page + 1}페이지`));
  return sec;
}

/** While typing, only refresh values that other actions (resize handle) may have changed. */
function updatePropsValues(): void {
  const o = selectedOverlay();
  if (!o) return;
  const size = document.getElementById("prop-size") as HTMLInputElement | null;
  if (size && document.activeElement !== size) size.value = String(o.fontSize ?? 11);
  const w = document.getElementById("prop-width") as HTMLInputElement | null;
  if (w && document.activeElement !== w) w.value = String(Math.round(o.w));
}

function helpSection(): HTMLElement {
  const mod = navigator.userAgent.includes("Mac") ? "⌘" : "Ctrl";
  return h(
    "section",
    { class: "sec help" },
    h(
      "div",
      { class: "muted small" },
      `끌어서 옮기기 · 모서리로 크기 조절 · 방향키로 미세 이동(Shift: 크게) · Delete 삭제 · ${mod}+Z 되돌리기 · ${mod}+D 복제`,
    ),
  );
}
