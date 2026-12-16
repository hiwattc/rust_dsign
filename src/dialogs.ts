// Modal dialogs, toasts and the busy indicator (the webview has no usable prompt/confirm).
import { ipc } from "./ipc";

export function h<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  attrs: Record<string, string> = {},
  ...children: (Node | string)[]
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === "class") el.className = v;
    else el.setAttribute(k, v);
  }
  el.append(...children);
  return el;
}

export interface ModalButton<T> {
  label: string;
  value: T;
  primary?: boolean;
  danger?: boolean;
}

let modalOpen = 0;
export function isModalOpen(): boolean {
  return modalOpen > 0;
}

/**
 * Show a dialog; resolves with the clicked button's value, or `cancelValue` on Esc /
 * click outside. `beforeClose` may veto a button (return false), e.g. for validation.
 */
export function modal<T>(opts: {
  title: string;
  body: Node | string;
  buttons: ModalButton<T>[];
  cancelValue: T;
  wide?: boolean;
  beforeClose?: (v: T) => boolean;
  initialFocus?: HTMLElement;
}): Promise<T> {
  return new Promise((resolve) => {
    modalOpen++;
    const back = h("div", { class: "modal-back" });
    const box = h("div", { class: `modal${opts.wide ? " wide" : ""}`, role: "dialog", "aria-modal": "true" });
    const title = h("div", { class: "modal-title" }, opts.title);
    const body = h("div", { class: "modal-body" });
    body.append(typeof opts.body === "string" ? h("p", {}, opts.body) : opts.body);
    const foot = h("div", { class: "modal-foot" });
    const close = (v: T) => {
      if (opts.beforeClose && !opts.beforeClose(v)) return;
      modalOpen--;
      document.removeEventListener("keydown", onKey, true);
      back.remove();
      resolve(v);
    };
    for (const b of opts.buttons) {
      const btn = h("button", { type: "button", class: `btn${b.primary ? " primary" : ""}${b.danger ? " danger" : ""}` }, b.label);
      btn.addEventListener("click", () => close(b.value));
      foot.append(btn);
    }
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        modalOpen--;
        document.removeEventListener("keydown", onKey, true);
        back.remove();
        resolve(opts.cancelValue);
      } else if (e.key === "Enter" && !(e.target instanceof HTMLTextAreaElement)) {
        const primary = opts.buttons.find((b) => b.primary);
        if (primary) {
          e.preventDefault();
          e.stopPropagation();
          close(primary.value);
        }
      }
    };
    document.addEventListener("keydown", onKey, true);
    back.addEventListener("pointerdown", (e) => {
      if (e.target === back) {
        modalOpen--;
        document.removeEventListener("keydown", onKey, true);
        back.remove();
        resolve(opts.cancelValue);
      }
    });
    box.append(title, body, foot);
    back.append(box);
    document.body.append(back);
    const focus = opts.initialFocus ?? (foot.querySelector(".primary") as HTMLElement | null);
    setTimeout(() => focus?.focus(), 0);
  });
}

export async function confirmBox(title: string, text: string, ok = "확인", danger = false): Promise<boolean> {
  return modal({
    title,
    body: text,
    buttons: [
      { label: "취소", value: false },
      { label: ok, value: true, primary: !danger, danger },
    ],
    cancelValue: false,
  });
}

export async function alertBox(title: string, text: string): Promise<void> {
  await modal({ title, body: text, buttons: [{ label: "확인", value: true, primary: true }], cancelValue: true });
}

export async function promptBox(title: string, label: string, value: string, ok = "확인"): Promise<string | null> {
  const input = h("input", { type: "text", class: "input", value, spellcheck: "false" });
  const body = h("label", { class: "field" }, h("span", {}, label), input);
  setTimeout(() => input.select(), 0);
  const r = await modal({
    title,
    body,
    buttons: [
      { label: "취소", value: false },
      { label: ok, value: true, primary: true },
    ],
    cancelValue: false,
    initialFocus: input,
    beforeClose: (v) => !v || input.value.trim().length > 0,
  });
  return r ? input.value.trim() : null;
}

// ---- toasts -----------------------------------------------------------------------------

export function toast(
  text: string,
  opts: { kind?: "info" | "error" | "success"; actions?: { label: string; run: () => void }[]; ms?: number } = {},
): void {
  const host = document.getElementById("toasts") as HTMLElement;
  const el = h("div", { class: `toast ${opts.kind ?? "info"}`, role: "status" }, h("span", { class: "toast-text" }, text));
  const actions = [...(opts.actions ?? [])];
  if (opts.kind === "error") actions.push({ label: "자세히", run: () => void showErrorDetail() });
  for (const a of actions) {
    const b = h("button", { type: "button", class: "toast-btn" }, a.label);
    b.addEventListener("click", () => {
      a.run();
      el.remove();
    });
    el.append(b);
  }
  const x = h("button", { type: "button", class: "toast-x", "aria-label": "닫기" }, "×");
  x.addEventListener("click", () => el.remove());
  el.append(x);
  host.append(el);
  const ms = opts.ms ?? (opts.kind === "error" ? 9000 : opts.actions?.length ? 12000 : 4000);
  setTimeout(() => el.remove(), ms);
}

/** Technical detail of the last backend error, with a copy button (for reporting problems). */
async function showErrorDetail(): Promise<void> {
  const d = await ipc.lastError().catch(() => null);
  if (!d) {
    toast("자세한 오류 정보가 없습니다.");
    return;
  }
  const report = `dsign ${d.version}\n${d.message}\n\n${d.detail}`;
  const pre = h("pre", { class: "error-detail" }, report);
  const body = h(
    "div",
    {},
    pre,
    h("p", { class: "muted" }, `로그 파일: ${d.logFile ?? "(없음)"}`),
  );
  const v = await modal({
    title: "오류 자세히",
    body,
    wide: true,
    cancelValue: "close",
    buttons: [
      { label: "복사", value: "copy", primary: true },
      { label: "닫기", value: "close" },
    ],
  });
  if (v === "copy") {
    await navigator.clipboard.writeText(report).then(
      () => toast("오류 내용을 복사했습니다.", { kind: "success" }),
      () => toast("복사하지 못했습니다. 내용을 직접 선택해 복사하세요."),
    );
  }
}

// ---- busy -------------------------------------------------------------------------------

let busyDepth = 0;
export async function busy<T>(message: string, work: () => Promise<T>): Promise<T> {
  const el = document.getElementById("busy") as HTMLElement;
  const msg = document.getElementById("busy-msg") as HTMLElement;
  busyDepth++;
  msg.textContent = message;
  // Short operations should not flash the overlay.
  const timer = setTimeout(() => (el.hidden = false), 150);
  try {
    return await work();
  } finally {
    clearTimeout(timer);
    busyDepth--;
    if (busyDepth === 0) el.hidden = true;
  }
}

// ---- signature pad ----------------------------------------------------------------------

/** Draw a signature with mouse / pen; resolves to a PNG data URL and a name. */
export async function signaturePad(): Promise<{ png: string; name: string } | null> {
  const W = 640;
  const H = 240;
  const dpr = Math.max(2, window.devicePixelRatio || 1);
  const canvas = h("canvas", { class: "pad" });
  canvas.width = W * dpr;
  canvas.height = H * dpr;
  canvas.style.width = `${W}px`;
  canvas.style.height = `${H}px`;
  const ctx = canvas.getContext("2d") as CanvasRenderingContext2D;
  ctx.scale(dpr, dpr);
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  let color = "#111111";
  let width = 3;
  let empty = true;

  let last: { x: number; y: number; t: number } | null = null;
  canvas.addEventListener("pointerdown", (e) => {
    canvas.setPointerCapture(e.pointerId);
    const r = canvas.getBoundingClientRect();
    last = { x: e.clientX - r.left, y: e.clientY - r.top, t: e.timeStamp };
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.arc(last.x, last.y, width / 2, 0, Math.PI * 2);
    ctx.fill();
    empty = false;
  });
  canvas.addEventListener("pointermove", (e) => {
    if (!last) return;
    const r = canvas.getBoundingClientRect();
    const p = { x: e.clientX - r.left, y: e.clientY - r.top, t: e.timeStamp };
    const dist = Math.hypot(p.x - last.x, p.y - last.y);
    const speed = dist / Math.max(1, p.t - last.t);
    // Faster strokes are a little thinner, like ink.
    const pressure = e.pressure > 0 && e.pointerType === "pen" ? e.pressure * 1.6 : 1;
    ctx.lineWidth = Math.max(1.2, width * pressure * (1.15 - Math.min(0.55, speed * 0.25)));
    ctx.strokeStyle = color;
    ctx.beginPath();
    ctx.moveTo(last.x, last.y);
    ctx.lineTo(p.x, p.y);
    ctx.stroke();
    last = p;
  });
  const end = () => (last = null);
  canvas.addEventListener("pointerup", end);
  canvas.addEventListener("pointercancel", end);

  const name = h("input", { type: "text", class: "input", value: "내 서명", spellcheck: "false" });
  const clear = h("button", { type: "button", class: "btn" }, "지우기");
  clear.addEventListener("click", () => {
    ctx.clearRect(0, 0, W, H);
    empty = true;
  });
  const inks = h("div", { class: "seg" });
  for (const [label, value] of [
    ["검정", "#111111"],
    ["파랑", "#1A3FB5"],
  ]) {
    const b = h("button", { type: "button", class: value === color ? "on" : "" }, label);
    b.addEventListener("click", () => {
      color = value;
      inks.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
    });
    inks.append(b);
  }
  const thick = h("div", { class: "seg" });
  for (const [label, value] of [
    ["가늘게", 2],
    ["보통", 3],
    ["굵게", 4.5],
  ] as const) {
    const b = h("button", { type: "button", class: value === width ? "on" : "" }, label);
    b.addEventListener("click", () => {
      width = value;
      thick.querySelectorAll("button").forEach((x) => x.classList.toggle("on", x === b));
    });
    thick.append(b);
  }
  const hint = h("div", { class: "pad-hint" }, "마우스·펜·터치패드로 아래 칸에 서명하세요. 여백은 저장할 때 자동으로 잘립니다.");
  const body = h(
    "div",
    { class: "pad-wrap" },
    hint,
    h("div", { class: "pad-frame" }, canvas, h("div", { class: "pad-line" })),
    h("div", { class: "pad-tools" }, inks, thick, h("span", { class: "spacer" }), clear),
    h("label", { class: "field" }, h("span", {}, "이름"), name),
  );
  const ok = await modal({
    title: "서명 직접 그리기",
    body,
    wide: true,
    buttons: [
      { label: "취소", value: false },
      { label: "저장", value: true, primary: true },
    ],
    cancelValue: false,
    beforeClose: (v) => {
      if (v && empty) {
        hint.textContent = "먼저 서명을 그려 주세요.";
        hint.classList.add("err");
        return false;
      }
      return true;
    },
  });
  if (!ok) return null;
  return { png: canvas.toDataURL("image/png"), name: name.value.trim() || "내 서명" };
}
