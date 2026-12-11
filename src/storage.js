import fs from "node:fs";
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
