import { randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { link, mkdir, readFile, rm, stat } from "node:fs/promises";
import path from "node:path";
import { Transform, type Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { Storage, type File } from "@google-cloud/storage";

const SIDECAR = "http://127.0.0.1:1106";
const MAX_MEDIA_BYTES = 45_000_000;
const acceptedMimeTypes = new Set(["image/jpeg", "image/png", "image/webp", "video/mp4"]);
const extensionByMimeType: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "video/mp4": "mp4",
};
const mimeTypeByExtension = Object.fromEntries(
  Object.entries(extensionByMimeType).map(([mimeType, extension]) => [extension, mimeType]),
);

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

function mediaDirectory(): string | null {
  const configured = process.env.MEDIA_DIR?.trim();
  return configured ? path.resolve(configured) : null;
}

function localObjectInfo(objectPath: string): { filePath: string; mimeType: string } | null {
  if (!objectPath.startsWith("/media/")) return null;
  const match = objectPath.match(/^\/media\/scheduled\/([a-f0-9-]{36})\.(jpg|png|webp|mp4)$/i);
  if (!match) throw Object.assign(new Error("مسار الملف المجدول غير صالح"), { status: 404 });
  const root = mediaDirectory();
  if (!root) {
    throw Object.assign(new Error("يلزم MEDIA_DIR للوصول إلى ملف الوسيط المحلي"), { status: 503 });
  }
  return {
    filePath: path.join(root, "scheduled", `${match[1]}.${match[2].toLowerCase()}`),
    mimeType: mimeTypeByExtension[match[2].toLowerCase()]!,
  };
}

async function ensureLocalDirectory(): Promise<string> {
  const root = mediaDirectory();
  if (!root) throw Object.assign(new Error("MEDIA_DIR غير مُعدّ"), { status: 503 });
  const directory = path.join(root, "scheduled");
  await mkdir(directory, { recursive: true, mode: 0o700 });
  return directory;
}

function uploadLimitForMimeType(mimeType: string): number {
  return mimeType.startsWith("image/") ? 10_000_000 : MAX_MEDIA_BYTES;
}

function fileError(message: string, status: number) {
  return Object.assign(new Error(message), { status });
}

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

export async function createScheduledUploadUrl(
  contentType?: string,
  requestOrigin?: string,
) {
  if (mediaDirectory()) {
    const normalizedContentType = contentType ?? "";
    const extension = extensionByMimeType[normalizedContentType];
    if (!extension || !requestOrigin) {
      throw fileError("نوع الملف أو عنوان الرفع المحلي غير صالح", 400);
    }
    await ensureLocalDirectory();
    const uploadId = randomUUID();
    const uploadUrl = new URL(
      `/api/mz/scheduled-messages/upload/${uploadId}.${extension}`,
      requestOrigin,
    ).toString();
    return {
      uploadUrl,
      objectPath: `/media/scheduled/${uploadId}.${extension}`,
      maxSize: uploadLimitForMimeType(normalizedContentType),
    };
  }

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

export async function receiveScheduledMediaUpload(
  uploadId: string,
  contentType: string,
  request: Readable,
): Promise<void> {
  const upload = uploadId.match(/^([a-f0-9-]{36})\.(jpg|png|webp|mp4)$/i);
  if (!upload || !extensionByMimeType[contentType]) {
    throw fileError("مسار الرفع أو نوع الملف غير صالح", 400);
  }
  const [, id, extension] = upload;
  if (extensionByMimeType[contentType] !== extension?.toLowerCase()) {
    throw fileError("نوع الملف لا يطابق رابط الرفع", 400);
  }
  const directory = await ensureLocalDirectory();
  const temporaryPath = path.join(directory, `.${id}.${randomUUID()}.partial`);
  const finalPath = path.join(directory, `${id}.${extension!.toLowerCase()}`);
  let size = 0;
  const limit = uploadLimitForMimeType(contentType);

  try {
    const limiter = new Transform({
      transform(chunk: Buffer, _encoding, callback) {
        size += chunk.length;
        if (size > limit) {
          callback(fileError("حجم الملف أكبر من الحد المسموح", 413));
          return;
        }
        callback(null, chunk);
      },
    });
    await pipeline(request, limiter, createWriteStream(temporaryPath, { flags: "wx", mode: 0o600 }));
    if (size === 0) throw fileError("الملف المرفوع فارغ", 400);
    try {
      await link(temporaryPath, finalPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "EEXIST") {
        throw fileError("رابط الرفع استُخدم من قبل", 409);
      }
      throw error;
    }
  } finally {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
  }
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
  const local = localObjectInfo(objectPath);
  if (local) {
    if (local.mimeType !== expectedMimeType) {
      throw fileError("نوع الملف المرفوع لا يطابق البيانات المحفوظة", 400);
    }
    const info = await stat(local.filePath).catch(() => {
      throw fileError("الملف غير موجود في مجلد الوسائط", 404);
    });
    if (info.size <= 0 || info.size > MAX_MEDIA_BYTES || (expectedSize !== null && info.size !== expectedSize)) {
      throw fileError("حجم الملف المخزن لا يطابق البيانات المحفوظة", 400);
    }
    return readFile(local.filePath);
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
  const local = localObjectInfo(objectPath);
  if (local) {
    if (local.mimeType !== expectedMimeType) {
      throw fileError("نوع الملف المرفوع لا يطابق البيانات المرسلة", 400);
    }
    const info = await stat(local.filePath).catch(() => {
      throw fileError("الملف غير موجود في مجلد الوسائط", 404);
    });
    if (info.size !== expectedSize || expectedSize > MAX_MEDIA_BYTES) {
      throw fileError("حجم الملف المرفوع لا يطابق البيانات المرسلة", 400);
    }
    return;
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
  const local = localObjectInfo(objectPath);
  if (local) {
    if (local.mimeType !== mimeType) {
      throw fileError("نوع الملف لا يطابق البيانات المحفوظة", 400);
    }
    const info = await stat(local.filePath).catch(() => {
      throw fileError("الملف غير موجود في مجلد الوسائط", 404);
    });
    if (info.size <= 0 || info.size > MAX_MEDIA_BYTES) {
      throw fileError("حجم الملف المخزن خارج الحد المسموح", 400);
    }
    response.set({
      "Content-Type": mimeType,
      "Content-Length": String(info.size),
      "Content-Disposition": "inline",
      "Cache-Control": "private, no-store",
      "X-Content-Type-Options": "nosniff",
    });
    const { createReadStream } = await import("node:fs");
    createReadStream(local.filePath).on("error", (error) => response.destroy(error)).pipe(response);
    return;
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
  const local = localObjectInfo(objectPath);
  if (local) {
    await rm(local.filePath, { force: true });
    return;
  }
  const match = objectPath.match(/^\/objects\/scheduled\/([a-f0-9-]{36})$/i);
  if (!match) throw fileError("مسار الملف غير صالح", 404);
  const { bucket, prefix } = privateDirectory();
  await storage.bucket(bucket).file(`${prefix}/scheduled/${match[1]}`).delete({ ignoreNotFound: true });
}
