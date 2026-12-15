/** The start of a WebP file in each of its three forms, as a data URL. */
export function webp(form: 'VP8 ' | 'VP8L' | 'VP8X', width: number, height: number): string {
  const bytes = new Uint8Array(40);
  const view = new DataView(bytes.buffer);
  const ascii = (at: number, text: string) =>
    [...text].forEach((c, i) => (bytes[at + i] = c.charCodeAt(0)));
  ascii(0, 'RIFF');
  ascii(8, 'WEBP');
  ascii(12, form);
  if (form === 'VP8 ') {
    bytes.set([0x9d, 0x01, 0x2a], 23);
    view.setUint16(26, width, true);
    view.setUint16(28, height, true);
  } else if (form === 'VP8L') {
    bytes[20] = 0x2f;
    view.setUint32(21, (width - 1) | ((height - 1) << 14), true);
  } else {
    view.setUint32(24, width - 1, true);
    view.setUint16(27, (height - 1) & 0xffff, true);
    bytes[29] = (height - 1) >> 16;
  }
  return `data:image/webp;base64,${btoa(String.fromCharCode(...bytes))}`;
}
