// ─────────────────────────────────────────────────────────────────────────────
//  src/lib/signatureValidation.js
//  Strict byte-level validation for submitted signature data URLs.
// ─────────────────────────────────────────────────────────────────────────────

export const MAX_DECODED_BYTES = 500 * 1024; // 500 KB
export const MAX_SIGNATURE_BODY_LIMIT = '720kb'; // Enough for 500 KB image in base64 (~683 KB) + JSON fields
export const MIN_SIGNATURE_WIDTH = 100;
export const MIN_SIGNATURE_HEIGHT = 40;
export const MAX_SIGNATURE_WIDTH = 1200;
export const MAX_SIGNATURE_HEIGHT = 600;

const DATA_URL_PREFIX_RE = /^data:image\/(png|jpeg);base64,/;
const BASE64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_SOF_MARKERS = new Set([
  0xc0, 0xc1, 0xc2, 0xc3,
  0xc5, 0xc6, 0xc7,
  0xc9, 0xca, 0xcb,
  0xcd, 0xce, 0xcf,
]);

const GENERIC_INVALID_ERROR = 'Please provide a valid PNG or JPEG signature image (100×40 to 1200×600 pixels, up to 500 KB).';

/**
 * Parse PNG dimensions and verify chunk framing down to IDAT and IEND.
 * Returns { width, height } or null if truncated/corrupt.
 */
function parsePngDimensions(buf) {
  if (buf.length < 33) return null;
  if (!buf.subarray(0, 8).equals(PNG_MAGIC)) return null;

  let offset = 8;
  let width = 0;
  let height = 0;
  let seenIhdr = false;
  let seenIdat = false;
  let seenIend = false;

  while (offset + 12 <= buf.length) {
    const chunkLen = buf.readUInt32BE(offset);
    const typeBuf = buf.subarray(offset + 4, offset + 8);
    const type = typeBuf.toString('ascii');

    // Valid PNG chunk types consist of ASCII letters A-Z / a-z
    if (!/^[A-Za-z]{4}$/.test(type)) return null;

    const dataStart = offset + 8;
    const dataEnd = dataStart + chunkLen;
    const crcEnd = dataEnd + 4;
    if (crcEnd > buf.length) return null;

    if (!seenIhdr) {
      if (type !== 'IHDR' || chunkLen !== 13) return null;
      width = buf.readUInt32BE(dataStart);
      height = buf.readUInt32BE(dataStart + 4);
      seenIhdr = true;
    } else if (type === 'IDAT') {
      seenIdat = true;
    } else if (type === 'IEND') {
      if (chunkLen !== 0) return null;
      seenIend = true;
      offset = crcEnd;
      break;
    }

    offset = crcEnd;
  }

  if (!seenIhdr || !seenIdat || !seenIend || offset !== buf.length) {
    return null;
  }

  return { width, height };
}

/**
 * Parse JPEG dimensions from SOF marker and verify marker structure and EOI.
 * Returns { width, height } or null if truncated/corrupt.
 */
function parseJpegDimensions(buf) {
  if (buf.length < 4) return null;
  if (buf[0] !== 0xff || buf[1] !== 0xd8 || buf[2] !== 0xff) return null;

  let pos = 2;
  let width = 0;
  let height = 0;
  let seenSof = false;
  let seenEoi = false;

  while (pos < buf.length) {
    // Expect marker prefix 0xFF
    if (buf[pos] !== 0xff) return null;
    while (pos < buf.length && buf[pos] === 0xff) pos++;
    if (pos >= buf.length) return null;

    const marker = buf[pos++];
    // 0x00 is byte-stuffing (invalid outside entropy stream), 0xD8 SOI shouldn't repeat
    if (marker === 0x00 || marker === 0xd8) return null;

    // EOI marker terminates image
    if (marker === 0xd9) {
      seenEoi = true;
      break;
    }

    // Standalone markers without length
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) {
      continue;
    }

    // Segment length (2 bytes big-endian, includes the 2 length bytes)
    if (pos + 2 > buf.length) return null;
    const segLen = buf.readUInt16BE(pos);
    if (segLen < 2 || pos + segLen > buf.length) return null;

    if (JPEG_SOF_MARKERS.has(marker)) {
      if (segLen < 8) return null;
      height = buf.readUInt16BE(pos + 3);
      width = buf.readUInt16BE(pos + 5);
      seenSof = true;
    }

    pos += segLen;

    // After Start of Scan (0xDA), scan entropy-coded data until next non-stuffed marker
    if (marker === 0xda) {
      while (pos < buf.length) {
        if (buf[pos] !== 0xff) {
          pos++;
          continue;
        }
        // Look ahead past consecutive 0xFF fill bytes
        let nextPos = pos + 1;
        while (nextPos < buf.length && buf[nextPos] === 0xff) nextPos++;
        if (nextPos >= buf.length) return null;

        const nextMarker = buf[nextPos];
        // Stuffed byte 0xFF 0x00 or restart marker 0xD0..0xD7 stays inside entropy stream
        if (nextMarker === 0x00 || (nextMarker >= 0xd0 && nextMarker <= 0xd7)) {
          pos = nextPos + 1;
          continue;
        }
        // Found next structural marker (e.g. EOI or another scan/table); resume marker loop at last 0xFF
        pos = nextPos - 1;
        break;
      }
    }
  }

  if (!seenSof || !seenEoi) return null;
  return { width, height };
}

/**
 * Validate a submitted signature data URL.
 * Never returns or logs raw image data in error messages.
 *
 * @param {unknown} dataUrl
 * @returns {{ ok: true, mimeType: 'image/png' | 'image/jpeg', width: number, height: number, bytes: number } | { ok: false, error: string }}
 */
export function validateSignatureImage(dataUrl) {
  if (typeof dataUrl !== 'string') {
    return { ok: false, error: GENERIC_INVALID_ERROR };
  }

  const prefixMatch = DATA_URL_PREFIX_RE.exec(dataUrl);
  if (!prefixMatch) {
    return { ok: false, error: GENERIC_INVALID_ERROR };
  }

  const declaredKind = prefixMatch[1]; // 'png' | 'jpeg'
  const b64 = dataUrl.slice(prefixMatch[0].length);

  // Quick upper bound on base64 chars before decoding (500 KB binary => 682,668 base64 chars)
  const maxBase64Chars = Math.ceil(MAX_DECODED_BYTES / 3) * 4;
  if (!b64 || b64.length > maxBase64Chars || b64.length % 4 !== 0 || !BASE64_RE.test(b64)) {
    return { ok: false, error: GENERIC_INVALID_ERROR };
  }

  const buf = Buffer.from(b64, 'base64');
  if (buf.length === 0 || buf.length > MAX_DECODED_BYTES) {
    return { ok: false, error: GENERIC_INVALID_ERROR };
  }

  const dims = declaredKind === 'png' ? parsePngDimensions(buf) : parseJpegDimensions(buf);
  if (!dims) {
    return { ok: false, error: GENERIC_INVALID_ERROR };
  }

  const { width, height } = dims;
  if (
    width < MIN_SIGNATURE_WIDTH ||
    width > MAX_SIGNATURE_WIDTH ||
    height < MIN_SIGNATURE_HEIGHT ||
    height > MAX_SIGNATURE_HEIGHT
  ) {
    return { ok: false, error: GENERIC_INVALID_ERROR };
  }

  return {
    ok: true,
    mimeType: `image/${declaredKind}`,
    width,
    height,
    bytes: buf.length,
  };
}
