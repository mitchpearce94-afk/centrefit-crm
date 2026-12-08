"use client";

import jsQR from "jsqr";

type BarcodeDetectorLike = { detect(source: CanvasImageSource): Promise<Array<{ rawValue: string }>> };
type BarcodeDetectorCtor = new (opts?: { formats?: string[] }) => BarcodeDetectorLike;

let detector: BarcodeDetectorLike | null | undefined;

/** Native BarcodeDetector where the browser has it (Chrome/Android), jsQR everywhere else (iOS Safari). */
export async function decodeQrFromCanvas(canvas: HTMLCanvasElement): Promise<string | null> {
  if (detector === undefined) {
    const Ctor = (globalThis as unknown as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector;
    detector = Ctor ? new Ctor({ formats: ["qr_code"] }) : null;
  }
  if (detector) {
    try {
      const found = await detector.detect(canvas);
      if (found[0]?.rawValue) return found[0].rawValue;
      return null;
    } catch {
      detector = null; // fall through to jsQR from now on
    }
  }
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const hit = jsQR(img.data, img.width, img.height, { inversionAttempts: "dontInvert" });
  return hit?.data ?? null;
}

/** A label encodes https://crm.centrefit.com.au/stock/B-012 — accept that, a bare code, or any URL whose last segment looks like one. */
export function binCodeFromScan(text: string): string | null {
  const t = text.trim();
  const m = t.match(/\/stock\/([^/?#]+)/i);
  if (m) return decodeURIComponent(m[1]);
  if (/^[A-Z0-9][A-Z0-9-]{1,23}$/i.test(t)) return t.toUpperCase();
  return null;
}
