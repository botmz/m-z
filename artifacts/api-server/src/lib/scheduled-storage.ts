import { randomUUID } from "node:crypto";
import { Storage, type File } from "@google-cloud/storage";

const SIDECAR = "http://127.0.0.1:1106";
const MAX_MEDIA_BYTES = 45_000_000;
const acceptedMimeTypes = new Set(["image/jpeg", "image/png", "image/webp", "video/mp4"]);

const storage = new Storage({
  credentials: {
    audience: "replit",
    subject_token_type: "access_token",
    token_url: `${SIDECAR}/token`,
    type: "external_account",
    credential_source: {
      url: `${SIDECAR}/credential`,
      format: { type: "json", subject_token_field_name: "access_token" },
    },
    universe_domain: "googleapis.com",
  },
  projectId: "",
});

function privateDirectory(): { bucket: string; prefix: string } {
  const directory = process.env.PRIVATE_OBJECT_DIR?.trim();
  if (!directory) {
    throw Object.assign(new Error("مساحة تخزين الملفات الخاصة غير مهيأة"), { status: 503 });
  }
  const parts = directory.replace(/^\/+|\/+$/g, "").split("/");
  const bucket = parts.shift();
  if (!bucket || parts.length === 0) {
    throw Object.assign(new Error("مسار تخزين الملفات الخاصة غير صالح"), { status: 503 });
  }
  return { bucket, prefix: parts.join("/") };
}

function pathForObject(file: File): string {
  const { bucket, prefix } = privateDirectory();
  if (file.bucket.name !== bucket || !file.name.startsWith(`${prefix}/scheduled/`)) {
    throw Object.assign(new Error("مسار الملف المجدول غير صالح"), { status: 404 });
  }
  return `/objects/${file.name.slice(prefix.length + 1)}`;
}

export async function createScheduledUploadUrl() {
  const { bucket, prefix } = privateDirectory();
  const objectName = `${prefix}/scheduled/${randomUUID()}`;
  const response = await fetch(`${SIDECAR}/object-storage/signed-object-url`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      bucket_name: bucket,
      object_name: objectName,
      method: "PUT",
      expires_at: new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!response.ok) {
    throw Object.assign(new Error("تعذر تجهيز رابط رفع آمن للملف"), { status: 503 });
  }
  const result = await response.json() as { signed_url?: string };
  if (!result.signed_url) throw Object.assign(new Error("لم تُنشأ وصلة رفع للملف"), { status: 503 });
  const file = storage.bucket(bucket).file(objectName);
  return { uploadUrl: result.signed_url, objectPath: pathForObject(file), maxSize: MAX_MEDIA_BYTES };
}

export async function getScheduledObject(objectPath: string): Promise<File> {
  const match = objectPath.match(/^\/objects\/scheduled\/([a-f0-9-]{36})$/i);
  if (!match) throw Object.assign(new Error("مسار الملف غير صالح"), { status: 404 });
  const { bucket, prefix } = privateDirectory();
  const file = storage.bucket(bucket).file(`${prefix}/scheduled/${match[1]}`);
  const [exists] = await file.exists();
  if (!exists) throw Object.assign(new Error("الملف غير موجود في التخزين الخاص"), { status: 404 });
  return file;
}

export async function downloadScheduledMedia(
  objectPath: string,
  expectedMimeType: string,
  expectedSize: number | null,
): Promise<Buffer> {
  if (!acceptedMimeTypes.has(expectedMimeType)) {
    throw Object.assign(new Error("نوع الملف غير مسموح به"), { status: 400 });
  }
  const file = await getScheduledObject(objectPath);
  const [metadata] = await file.getMetadata();
  const actualSize = Number(metadata.size);
  if (!Number.isFinite(actualSize) || actualSize <= 0 || actualSize > MAX_MEDIA_BYTES) {
    throw Object.assign(new Error("حجم الملف المخزن خارج الحد المسموح"), { status: 400 });
  }
  if (expectedSize !== null && actualSize !== expectedSize) {
    throw Object.assign(new Error("حجم الملف المرفوع لا يطابق البيانات المحفوظة"), { status: 400 });
  }
  const storedMimeType = String(metadata.contentType ?? "").split(";")[0];
  if (storedMimeType && storedMimeType !== expectedMimeType) {
    throw Object.assign(new Error("نوع الملف المرفوع لا يطابق البيانات المحفوظة"), { status: 400 });
  }
  const [buffer] = await file.download();
  return buffer;
}

export async function verifyScheduledUpload(
  objectPath: string,
  expectedMimeType: string,
  expectedSize: number,
): Promise<void> {
  if (!acceptedMimeTypes.has(expectedMimeType)) {
    throw Object.assign(new Error("نوع الملف غير مسموح به"), { status: 400 });
  }
  const file = await getScheduledObject(objectPath);
  const [metadata] = await file.getMetadata();
  if (Number(metadata.size) !== expectedSize || expectedSize > MAX_MEDIA_BYTES) {
    throw Object.assign(new Error("حجم الملف المرفوع لا يطابق البيانات المرسلة"), { status: 400 });
  }
  const storedMimeType = String(metadata.contentType ?? "").split(";")[0];
  if (storedMimeType && storedMimeType !== expectedMimeType) {
    throw Object.assign(new Error("نوع الملف المرفوع لا يطابق البيانات المرسلة"), { status: 400 });
  }
}

export async function streamScheduledMedia(
  objectPath: string,
  mimeType: string,
  response: import("express").Response,
): Promise<void> {
  if (!acceptedMimeTypes.has(mimeType)) {
    throw Object.assign(new Error("نوع الملف غير مسموح به"), { status: 400 });
  }
  const file = await getScheduledObject(objectPath);
  const [metadata] = await file.getMetadata();
  const size = Number(metadata.size);
  if (!Number.isFinite(size) || size <= 0 || size > MAX_MEDIA_BYTES) {
    throw Object.assign(new Error("حجم الملف المخزن خارج الحد المسموح"), { status: 400 });
  }
  response.set({
    "Content-Type": mimeType,
    "Content-Length": String(size),
    "Content-Disposition": "inline",
    "Cache-Control": "private, no-store",
    "X-Content-Type-Options": "nosniff",
  });
  file.createReadStream().on("error", (error) => response.destroy(error)).pipe(response);
}

export async function deleteScheduledObject(objectPath: string): Promise<void> {
  const file = await getScheduledObject(objectPath);
  await file.delete({ ignoreNotFound: true });
}
