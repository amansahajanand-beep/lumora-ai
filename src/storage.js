import fs from "node:fs";
import path from "node:path";
import { S3Client, PutObjectCommand, DeleteObjectCommand } from "@aws-sdk/client-s3";
import { config } from "./config.js";

// DigitalOcean Spaces (S3-compatible). Disabled unless all SPACES_* basics are set;
// then admin preview images fall back to local public/templates/.
const MIME = { jpeg: "image/jpeg", png: "image/png", webp: "image/webp" };
let client = null;
let clientKey = "";

function s3() {
  const { key, secret, endpoint } = config.spaces;
  const id = `${key}|${secret}|${endpoint}`;
  if (!client || clientKey !== id) {
    client = new S3Client({ region: config.spaces.region, endpoint, credentials: { accessKeyId: key, secretAccessKey: secret } });
    clientKey = id;
  }
  return client;
}

export const spacesEnabled = () => config.spaces.enabled;

/** Uploads a local file; returns its public URL. */
export async function uploadPublic(filePath, name, type) {
  const objectKey = [config.spaces.prefix, name].filter(Boolean).join("/");
  await s3().send(new PutObjectCommand({
    Bucket: config.spaces.bucket,
    Key: objectKey,
    Body: fs.readFileSync(filePath),
    ContentType: MIME[type] || "application/octet-stream",
    ACL: "public-read",
    CacheControl: "public, max-age=31536000, immutable",
  }));
  return `${config.spaces.publicUrl}/${objectKey}`;
}

export const isSpacesUrl = (url) => !!url && spacesEnabled() && url.startsWith(`${config.spaces.publicUrl}/`);

/** Best-effort delete of an object previously uploaded here (ignored for other URLs). */
export async function removeByUrl(url) {
  if (!isSpacesUrl(url)) return;
  const objectKey = url.slice(config.spaces.publicUrl.length + 1);
  try {
    await s3().send(new DeleteObjectCommand({ Bucket: config.spaces.bucket, Key: objectKey }));
  } catch (e) {
    console.warn("Spaces delete failed:", e.message);
  }
}

async function putVideoObject(tempPath, objectKey, bytes) {
  await s3().send(new PutObjectCommand({
    Bucket: config.spaces.bucket,
    Key: objectKey,
    Body: fs.createReadStream(tempPath),
    ContentLength: bytes,
    ContentType: "video/mp4",
    ACL: "public-read",
    CacheControl: "public, max-age=31536000, immutable",
  }));
}

/** Public https URL (Spaces) or "/videos/previews/<name>" (local fallback) a preview copy named `name` will have. */
export const previewUrlFor = (name) => (spacesEnabled()
  ? `${config.spaces.publicUrl}/${[config.spaces.previewPrefix, name].filter(Boolean).join("/")}`
  : `/videos/previews/${name}`);

/** Keeps a Mytrend preview video in our own storage (Spaces when configured, else public/videos/previews/). Returns { key, url, bytes }. */
export async function savePreview(tempPath, name) {
  const bytes = fs.statSync(tempPath).size;
  if (spacesEnabled()) {
    const objectKey = [config.spaces.previewPrefix, name].filter(Boolean).join("/");
    await putVideoObject(tempPath, objectKey, bytes);
    return { key: `spaces:${objectKey}`, url: previewUrlFor(name), bytes };
  }
  const dest = path.join(config.videosDir, "previews", name);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(tempPath, dest);
  return { key: `local:previews/${name}`, url: previewUrlFor(name), bytes };
}

/**
 * Keeps a generated video for good. DigitalOcean Spaces when configured (public-read, unguessable name),
 * otherwise public/videos/ on this server. The temporary file is left for the caller to delete.
 * Returns { key, url, bytes }: `url` is absolute for Spaces and "/videos/<name>" for the local copy.
 */
export async function saveVideo(tempPath, name) {
  const bytes = fs.statSync(tempPath).size;
  if (spacesEnabled()) {
    const objectKey = [config.spaces.videoPrefix, name].filter(Boolean).join("/");
    await putVideoObject(tempPath, objectKey, bytes);
    return { key: `spaces:${objectKey}`, url: `${config.spaces.publicUrl}/${objectKey}`, bytes };
  }
  const dest = path.join(config.videosDir, name); // name may hold a sub-folder, e.g. "previews/x.mp4"
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  fs.copyFileSync(tempPath, dest);
  return { key: `local:${name}`, url: `/videos/${name}`, bytes };
}
