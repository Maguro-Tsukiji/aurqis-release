export type ClipboardCopyResult = "copied" | "empty" | "unavailable" | "failed";

/**
 * Copy text to the system clipboard without throwing on missing or denied
 * clipboard permissions.
 */
export async function copyTextToClipboard(text: string): Promise<ClipboardCopyResult> {
  if (!text) return "empty";
  if (typeof navigator === "undefined" || !navigator.clipboard?.writeText) {
    return "unavailable";
  }
  try {
    await navigator.clipboard.writeText(text);
    return "copied";
  } catch {
    return "failed";
  }
}

/**
 * Convert an image data URL / URL into a PNG blob and write it to the system
 * clipboard using `ClipboardItem`.
 */
export async function copyImageToClipboard(src: string): Promise<ClipboardCopyResult> {
  if (!src) return "empty";
  if (
    typeof navigator === "undefined" ||
    !navigator.clipboard?.write ||
    typeof ClipboardItem === "undefined" ||
    typeof document === "undefined"
  ) {
    return "unavailable";
  }
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error("image load failed"));
      el.src = src;
    });
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    if (!w || !h) return "failed";
    const canvas = document.createElement("canvas");
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext("2d");
    if (!ctx) return "failed";
    ctx.drawImage(img, 0, 0);
    const pngBlob = await new Promise<Blob | null>((resolve) =>
      canvas.toBlob((blob) => resolve(blob), "image/png"),
    );
    if (!pngBlob) return "failed";
    await navigator.clipboard.write([new ClipboardItem({ "image/png": pngBlob })]);
    return "copied";
  } catch {
    return "failed";
  }
}
