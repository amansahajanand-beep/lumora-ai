import fs from "node:fs";
import crypto from "node:crypto";

// Photo checks for Mytrend uploads (its documented limits): JPEG or PNG, up to 10 MB, 256-4096 px per side.
// Pure helpers: no AILab code and no network.
export const PHOTO_MAX_BYTES = 10 * 1024 * 1024;
export const PHOTO_MIN_SIDE = 256;
export const PHOTO_MAX_SIDE = 4096;

/** { type: "jpeg"|"png"|null, width, height, bytes, sha256 } read from the file's own bytes (the client's mimetype is not trusted). */
export function inspectImage(filePath) {
  const buf = fs.readFileSync(filePath);
  const out = { type: null, width: 0, height: 0, bytes: buf.length, sha256: crypto.createHash("sha256").update(buf).digest("hex") };
  if (buf.length > 24 && buf.readUInt32BE(0) === 0x89504e47 && buf.toString("ascii", 12, 16) === "IHDR") {
    return { ...out, type: "png", width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  if (buf.length > 4 && buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i++; continue; }
      const marker = buf[i + 1];
      if (marker === 0xff) { i++; continue; }
      if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { i += 2; continue; }
      const len = buf.readUInt16BE(i + 2);
      // SOF0..SOF15 except DHT(C4), JPG(C8), DAC(CC)
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return { ...out, type: "jpeg", height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      }
      i += 2 + len;
    }
    return { ...out, type: "jpeg" }; // a JPEG whose size could not be read
  }
  return out;
}

/** null when the photo is acceptable, otherwise a short message for the user. */
export function photoProblem(info, label = "Photo") {
  if (!info.type) return `${label} must be a JPEG or PNG image`;
  if (info.bytes > PHOTO_MAX_BYTES) return `${label} is too large (max 10 MB)`;
  if (!info.width || !info.height) return `${label} size could not be read`;
  if (Math.min(info.width, info.height) < PHOTO_MIN_SIDE || Math.max(info.width, info.height) > PHOTO_MAX_SIDE) {
    return `${label} must be between ${PHOTO_MIN_SIDE} and ${PHOTO_MAX_SIDE} pixels on each side`;
  }
  return null;
}
