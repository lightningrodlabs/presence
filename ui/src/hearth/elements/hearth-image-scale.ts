// Adapted from Moss `src/renderer/src/groups/elements/scale-image.ts` at
// 3ae5522c. Changes: `scaleImage` takes the limits from `decideImageLimits`
// and returns undefined where Moss threw; it encodes through a canvas
// `toBlob` (not `OffscreenCanvas`), checks that the result is WebP and
// returns undefined when the canvas has no 2d context;
// `canEncodeWebp` is new; `fitWithin` is exported and unchanged.

import type { ImageAttachment } from '../hearth-attachment.js';

const QUALITIES = [0.85, 0.75, 0.65, 0.55, 0.45];

/** Scales down, never up, so that the longest side is at most `max`. */
export function fitWithin(
  width: number,
  height: number,
  max: number,
): { width: number; height: number } {
  const scale = Math.min(1, max / Math.max(width, height));
  return {
    width: Math.max(1, Math.round(width * scale)),
    height: Math.max(1, Math.round(height * scale)),
  };
}

function encodeWebp(canvas: HTMLCanvasElement, quality: number): Promise<Blob | undefined> {
  return new Promise(resolve => {
    canvas.toBlob(blob => resolve(blob?.type === 'image/webp' ? blob : undefined), 'image/webp', quality);
  });
}

/** Whether this webview can encode WebP. A browser that cannot returns PNG from `toBlob`. */
export async function canEncodeWebp(): Promise<boolean> {
  try {
    const canvas = document.createElement('canvas');
    canvas.width = 1;
    canvas.height = 1;
    return (await encodeWebp(canvas, 0.8)) !== undefined;
  } catch {
    return false;
  }
}

/**
 * Steps the longest side and the quality down until the data URL fits. Returns
 * undefined when the blob is not an image the browser can read or cannot be
 * made small enough.
 */
export async function scaleImage(
  file: Blob,
  limits: { maxSide: number; maxBytes: number },
): Promise<ImageAttachment | undefined> {
  let bitmap: ImageBitmap;
  try {
    bitmap = await createImageBitmap(file);
  } catch {
    return undefined;
  }
  try {
    for (let max = limits.maxSide; max >= 1; max = Math.floor(max / 2)) {
      const { width, height } = fitWithin(bitmap.width, bitmap.height, max);
      const canvas = document.createElement('canvas');
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext('2d');
      if (!context) return undefined;
      context.drawImage(bitmap, 0, 0, width, height);
      for (const quality of QUALITIES) {
        const encoded = await encodeWebp(canvas, quality);
        if (!encoded) return undefined;
        // The real bytes, as Moss compares them; the data URL is about a third longer.
        if (encoded.size <= limits.maxBytes) {
          return { kind: 'image', dataUrl: await toDataUrl(encoded), width, height };
        }
      }
    }
    return undefined;
  } finally {
    bitmap.close();
  }
}

function toDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result as string);
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
  });
}
