// Text, dates and check marks become PNG images: the same picture is shown on screen
// and stamped into the PDF, so what you see is exactly what gets saved (and Korean text
// needs no font embedding in the PDF).
import type { Overlay } from "./state";

/** Pixels per PDF point in the image (4 = 288 dpi). */
const SCALE = 4;
const FONT = '"Noto Sans KR", "Malgun Gothic", "Apple SD Gothic Neo", sans-serif';
export const LINE_HEIGHT = 1.3;

export interface Raster {
  url: string;
  /** Size in PDF points. */
  w: number;
  h: number;
}

const cache = new Map<string, Raster>();

function keyOf(o: Overlay): string {
  return JSON.stringify([o.kind, o.text ?? "", o.fontSize ?? 11, o.color ?? "#111111", !!o.bold]);
}

export function cachedRaster(o: Overlay): Raster | undefined {
  return cache.get(keyOf(o));
}

export async function rasterize(o: Overlay): Promise<Raster> {
  const key = keyOf(o);
  const hit = cache.get(key);
  if (hit) return hit;
  const r = o.kind === "check" ? drawCheck(o) : await drawText(o);
  cache.set(key, r);
  if (cache.size > 300) cache.delete(cache.keys().next().value as string);
  return r;
}

async function drawText(o: Overlay): Promise<Raster> {
  const size = o.fontSize ?? 11;
  const weight = o.bold ? 700 : 400;
  const text = (o.text ?? "").length > 0 ? (o.text as string) : " ";
  // Fontsource splits Noto Sans KR by unicode range: load the parts this text needs.
  try {
    await document.fonts.load(`${weight} 16px "Noto Sans KR"`, text);
  } catch {
    /* system font fallback */
  }
  const lines = text.split("\n");
  const c = document.createElement("canvas");
  const ctx = c.getContext("2d") as CanvasRenderingContext2D;
  const font = `${weight} ${size * SCALE}px ${FONT}`;
  ctx.font = font;
  const pad = size * 0.08;
  const widest = Math.max(...lines.map((l) => ctx.measureText(l).width)) / SCALE;
  const w = Math.max(widest + pad * 2, size * 0.6);
  const lh = size * LINE_HEIGHT;
  const h = lh * lines.length;
  c.width = Math.ceil(w * SCALE);
  c.height = Math.ceil(h * SCALE);
  ctx.font = font; // reset by the resize
  ctx.fillStyle = o.color ?? "#111111";
  ctx.textBaseline = "middle";
  lines.forEach((line, i) => ctx.fillText(line, pad * SCALE, (i + 0.5) * lh * SCALE));
  return { url: c.toDataURL("image/png"), w: c.width / SCALE, h: c.height / SCALE };
}

function drawCheck(o: Overlay): Raster {
  const size = (o.fontSize ?? 11) * 1.2;
  const c = document.createElement("canvas");
  c.width = c.height = Math.ceil(size * SCALE);
  const ctx = c.getContext("2d") as CanvasRenderingContext2D;
  const s = c.width;
  ctx.strokeStyle = o.color ?? "#111111";
  ctx.lineWidth = s * 0.13;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.beginPath();
  ctx.moveTo(s * 0.14, s * 0.55);
  ctx.lineTo(s * 0.4, s * 0.8);
  ctx.lineTo(s * 0.88, s * 0.2);
  ctx.stroke();
  return { url: c.toDataURL("image/png"), w: c.width / SCALE, h: c.height / SCALE };
}
