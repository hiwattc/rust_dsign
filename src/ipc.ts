// Typed wrappers around the Rust commands (src-tauri/src/commands.rs).
import { invoke } from "@tauri-apps/api/core";

export type Engine = "auto" | "office" | "libreOffice";
export type DocKind = "pdf" | "word" | "excel" | "powerPoint" | "html";

export interface OpenedDoc {
  sourcePath: string;
  pdfPath: string;
  name: string;
  kind: DocKind;
  /** "MS Office" / "LibreOffice" / null when the file was already a PDF. */
  engine: string | null;
}

export interface SignatureInfo {
  id: string;
  name: string;
  width: number;
  height: number;
  dataUrl: string;
}

export interface Placement {
  page: number;
  matrix: number[];
  image: number;
}

export interface EngineInfo {
  libreoffice: string | null;
  browser: string | null;
  officeHint: string;
}

export interface ErrorDetail {
  message: string;
  detail: string;
  version: string;
  logFile: string | null;
}

export const ipc = {
  lastError: () => invoke<ErrorDetail | null>("last_error"),
  startupFile: () => invoke<string | null>("startup_file"),
  openDocument: (path: string, engine: Engine) => invoke<OpenedDoc>("open_document", { path, engine }),
  readPdf: (path: string) => invoke<ArrayBuffer>("read_pdf", { path }),
  exportPdf: (pdfPath: string, outPath: string, images: string[], placements: Placement[]) =>
    invoke<string>("export_pdf", { args: { pdfPath, outPath, images, placements } }),
  listSignatures: () => invoke<SignatureInfo[]>("list_signatures"),
  importSignature: (path: string, name: string, clean: boolean) =>
    invoke<string>("import_signature", { path, name, clean }),
  saveDrawnSignature: (png: string, name: string) => invoke<string>("save_drawn_signature", { png, name }),
  deleteSignature: (id: string) => invoke<void>("delete_signature", { id }),
  renameSignature: (id: string, name: string) => invoke<void>("rename_signature", { id, name }),
  loadStore: <T>(name: "presets" | "settings" | "recent") => invoke<T | null>("load_store", { name }),
  saveStore: (name: "presets" | "settings" | "recent", value: unknown) => invoke<void>("save_store", { name, value }),
  engineInfo: () => invoke<EngineInfo>("engine_info"),
  openExternal: (path: string) => invoke<void>("open_external", { path }),
  revealPath: (path: string) => invoke<void>("reveal_path", { path }),
  pathExists: (path: string) => invoke<boolean>("path_exists", { path }),
};

/** Error text from a rejected invoke (the backend sends only the user message). */
export function errText(e: unknown): string {
  if (typeof e === "string") return e;
  if (e instanceof Error) return e.message;
  return String(e);
}
