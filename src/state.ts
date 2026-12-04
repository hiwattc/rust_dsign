// App state: the open document, the overlays placed on it, settings, undo history.
import { ipc, type Engine, type OpenedDoc, type SignatureInfo } from "./ipc";

export type OverlayKind = "signature" | "text" | "date" | "check";

/** Position and size are in PDF points at zoom 1, in the page's displayed orientation (origin top-left). */
export interface Overlay {
  id: string;
  page: number;
  x: number;
  y: number;
  w: number;
  h: number;
  kind: OverlayKind;
  sigId?: string;
  text?: string;
  fontSize?: number;
  color?: string;
  bold?: boolean;
}

export type DateFormat = "dot" | "dash" | "korean";

export interface Settings {
  engine: Engine;
  suffix: string;
  dateFormat: DateFormat;
  /** Default signature width in points (1 pt = 0.353 mm). */
  sigWidth: number;
  fontSize: number;
  revealAfterExport: boolean;
}

export const DEFAULT_SETTINGS: Settings = {
  engine: "auto",
  suffix: "_서명",
  dateFormat: "dot",
  sigWidth: 80,
  fontSize: 11,
  revealAfterExport: false,
};

export const INKS = [
  { id: "black", label: "검정", value: "#111111" },
  { id: "blue", label: "파랑", value: "#1A3FB5" },
  { id: "red", label: "빨강", value: "#C0161B" },
];

export const state = {
  doc: null as OpenedDoc | null,
  pageCount: 0,
  overlays: [] as Overlay[],
  selected: null as string | null,
  signatures: [] as SignatureInfo[],
  settings: { ...DEFAULT_SETTINGS } as Settings,
  dirty: false,
};

// ---- change notification ---------------------------------------------------------------
type Listener = () => void;
const listeners: Listener[] = [];
export function onChange(fn: Listener): void {
  listeners.push(fn);
}
export function emit(): void {
  for (const fn of listeners) fn();
}

// ---- undo ------------------------------------------------------------------------------
const undoStack: string[] = [];
const redoStack: string[] = [];

/** Call before a change to the overlays. */
export function snapshot(): void {
  undoStack.push(JSON.stringify(state.overlays));
  if (undoStack.length > 200) undoStack.shift();
  redoStack.length = 0;
}

export function undo(): boolean {
  const prev = undoStack.pop();
  if (prev === undefined) return false;
  redoStack.push(JSON.stringify(state.overlays));
  state.overlays = JSON.parse(prev);
  fixSelection();
  state.dirty = true;
  emit();
  return true;
}

export function redo(): boolean {
  const next = redoStack.pop();
  if (next === undefined) return false;
  undoStack.push(JSON.stringify(state.overlays));
  state.overlays = JSON.parse(next);
  fixSelection();
  state.dirty = true;
  emit();
  return true;
}

export function clearHistory(): void {
  undoStack.length = 0;
  redoStack.length = 0;
}

function fixSelection(): void {
  if (state.selected && !state.overlays.some((o) => o.id === state.selected)) state.selected = null;
}

// ---- helpers ---------------------------------------------------------------------------
let seq = 0;
export function newId(): string {
  seq += 1;
  return `o${Date.now().toString(36)}${seq}`;
}

export function selectedOverlay(): Overlay | null {
  return state.overlays.find((o) => o.id === state.selected) ?? null;
}

export function signatureById(id: string | undefined): SignatureInfo | undefined {
  return state.signatures.find((s) => s.id === id);
}

export function formatDate(fmt: DateFormat, d = new Date()): string {
  const y = d.getFullYear();
  const m = d.getMonth() + 1;
  const day = d.getDate();
  const p = (n: number) => String(n).padStart(2, "0");
  switch (fmt) {
    case "dash":
      return `${y}-${p(m)}-${p(day)}`;
    case "korean":
      return `${y}년 ${m}월 ${day}일`;
    default:
      return `${y}. ${p(m)}. ${p(day)}.`;
  }
}

export async function loadSettings(): Promise<void> {
  try {
    const s = await ipc.loadStore<Partial<Settings>>("settings");
    state.settings = { ...DEFAULT_SETTINGS, ...(s ?? {}) };
  } catch {
    state.settings = { ...DEFAULT_SETTINGS };
  }
}

export async function saveSettings(): Promise<void> {
  await ipc.saveStore("settings", state.settings);
}

export async function refreshSignatures(): Promise<void> {
  state.signatures = await ipc.listSignatures();
}

// ---- paths -----------------------------------------------------------------------------
export function sepOf(path: string): string {
  return path.includes("\\") ? "\\" : "/";
}
export function dirName(path: string): string {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return i >= 0 ? path.slice(0, i) : "";
}
export function baseName(path: string): string {
  const i = Math.max(path.lastIndexOf("/"), path.lastIndexOf("\\"));
  return i >= 0 ? path.slice(i + 1) : path;
}
export function stem(name: string): string {
  const i = name.lastIndexOf(".");
  return i > 0 ? name.slice(0, i) : name;
}
