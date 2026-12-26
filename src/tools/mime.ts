// Image sniffing for remote files (Pi exports only the local-file variant).
const starts = (b: Uint8Array, sig: number[], at = 0) => sig.every((v, i) => b[at + i] === v);
const ascii = (b: Uint8Array, at: number, s: string) => starts(b, [...s].map((c) => c.charCodeAt(0)), at);

/** PNG, JPEG, GIF, WebP and BMP, like Pi's read tool; animated PNG is not an image here either. */
export function detectSupportedImageMimeType(b: Uint8Array): string | null {
  if (starts(b, [0xff, 0xd8, 0xff])) return b[3] === 0xf7 ? null : "image/jpeg";
  if (starts(b, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    if (!ascii(b, 12, "IHDR")) return null;
    // acTL before the first IDAT marks an animated PNG.
    const text = Buffer.from(b).toString("latin1");
    const actl = text.indexOf("acTL");
    const idat = text.indexOf("IDAT");
    return actl >= 0 && (idat < 0 || actl < idat) ? null : "image/png";
  }
  if (ascii(b, 0, "GIF87a") || ascii(b, 0, "GIF89a")) return "image/gif";
  if (ascii(b, 0, "RIFF") && ascii(b, 8, "WEBP")) return "image/webp";
  if (ascii(b, 0, "BM") && b.length >= 26) return "image/bmp";
  return null;
}
