import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import { existsSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { logger } from "./logger";

export type TranslationFailureReason =
  | "engine_unavailable"
  | "engine_busy"
  | "model_download"
  | "storage_unavailable"
  | "invalid_model"
  | "inference_failed"
  | "invalid_translation"
  | "invalid_request"
  | "timeout"
  | "unsupported_language";

const failureMessages: Record<TranslationFailureReason, string> = {
  engine_unavailable: "محرك الترجمة المحلي غير جاهز؛ بقيت الرسالة في قائمة الانتظار.",
  engine_busy: "محرك الترجمة مشغول؛ بقيت الرسالة في قائمة الانتظار.",
  model_download: "تعذر تنزيل نموذج Argos مؤقتاً؛ بقيت الرسالة في قائمة الانتظار.",
  storage_unavailable: "مساحة تخزين نموذج الترجمة غير كافية؛ بقيت الرسالة في قائمة الانتظار.",
  invalid_model: "تعذر التحقق من نموذج Argos المحلي؛ لم تُرسل الرسالة.",
  inference_failed: "تعذرت ترجمة الرسالة محلياً؛ بقيت في قائمة الانتظار.",
  invalid_translation: "لم ينتج عن النموذج نص عربي صالح؛ لم تُرسل الرسالة.",
  invalid_request: "تعذر تجهيز نص الرسالة للترجمة؛ لم تُرسل الرسالة.",
  timeout: "تجاوزت الترجمة المحلية المهلة؛ بقيت الرسالة في قائمة الانتظار.",
  unsupported_language: "يدعم المحرك الترجمة من الإنجليزية إلى العربية فقط؛ لم تُرسل الرسالة.",
};

export class TranslationEngineError extends Error {
  readonly retryable: boolean;

  constructor(readonly reason: TranslationFailureReason) {
    super(failureMessages[reason]);
    this.name = "TranslationEngineError";
    this.retryable = !["invalid_model", "invalid_translation", "invalid_request", "unsupported_language"].includes(reason);
  }
}

type WorkerResponse = {
  id: number;
  ok: boolean;
  ready?: boolean;
  text?: string;
  reason?: string;
  rssBytes?: number;
  cpuUserSeconds?: number;
  cpuSystemSeconds?: number;
};

type PendingRequest = {
  resolve: (response: WorkerResponse) => void;
  reject: (error: TranslationEngineError) => void;
  timeout: ReturnType<typeof setTimeout>;
};

const moduleDirectory = path.dirname(fileURLToPath(import.meta.url));
const MAX_PENDING_TRANSLATIONS = 8;
const pendingRequests = new Map<number, PendingRequest>();
const expectedWorkerExits = new WeakSet<ChildProcessWithoutNullStreams>();
let pythonProcess: ChildProcessWithoutNullStreams | undefined;
let nextRequestId = 0;
let warmupPromise: Promise<void> | undefined;
let workerRssBytes: number | null = null;
let workerCpuSeconds: number | null = null;

function findWorkerScript(): string {
  const candidates = [
    path.resolve(process.cwd(), "python/argos_worker.py"),
    path.resolve(process.cwd(), "artifacts/api-server/python/argos_worker.py"),
    path.resolve(moduleDirectory, "../python/argos_worker.py"),
    path.resolve(moduleDirectory, "../../python/argos_worker.py"),
  ];
  const script = candidates.find(existsSync);
  if (!script) throw new TranslationEngineError("engine_unavailable");
  return script;
}

function findPython(scriptPath: string): string {
  if (process.env.ARGOS_PYTHON) return process.env.ARGOS_PYTHON;
  const workspaceRoots = [
    process.cwd(),
    path.resolve(process.cwd(), "../.."),
    path.resolve(path.dirname(scriptPath), "../../.."),
  ];
  for (const root of workspaceRoots) {
    const python = path.join(root, ".pythonlibs/bin/python");
    if (existsSync(python)) return python;
  }
  return "python3.11";
}

function pythonEnvironment(scriptPath: string): NodeJS.ProcessEnv {
  const roots = [
    process.cwd(),
    path.resolve(process.cwd(), "../.."),
    path.resolve(path.dirname(scriptPath), "../../.."),
  ];
  const packages = roots.map(root => path.join(root, ".argos-packages")).find(existsSync);
  const pythonPath = [packages, process.env.PYTHONPATH].filter(Boolean).join(path.delimiter);
  return {
    ...process.env,
    PYTHONUNBUFFERED: "1",
    OMP_NUM_THREADS: "1",
    OPENBLAS_NUM_THREADS: "1",
    ...(pythonPath ? { PYTHONPATH: pythonPath } : {}),
  };
}

function toTranslationError(reason: unknown): TranslationEngineError {
  const supported: TranslationFailureReason[] = [
    "engine_unavailable",
    "engine_busy",
    "model_download",
    "storage_unavailable",
    "invalid_model",
    "inference_failed",
    "invalid_translation",
    "invalid_request",
    "timeout",
    "unsupported_language",
  ];
  return new TranslationEngineError(
    typeof reason === "string" && supported.includes(reason as TranslationFailureReason)
      ? reason as TranslationFailureReason
      : "inference_failed",
  );
}

function settlePending(error: TranslationEngineError) {
  for (const [id, pending] of pendingRequests) {
    clearTimeout(pending.timeout);
    pending.reject(error);
    pendingRequests.delete(id);
  }
}

function recordResources(response: WorkerResponse) {
  if (Number.isFinite(response.rssBytes)) workerRssBytes = response.rssBytes!;
  if (Number.isFinite(response.cpuUserSeconds) && Number.isFinite(response.cpuSystemSeconds)) {
    workerCpuSeconds = response.cpuUserSeconds! + response.cpuSystemSeconds!;
  }
}

function startPythonWorker(): ChildProcessWithoutNullStreams {
  if (pythonProcess && pythonProcess.exitCode === null && !pythonProcess.killed) return pythonProcess;
  const scriptPath = findWorkerScript();
  const child = spawn(findPython(scriptPath), [scriptPath], {
    env: pythonEnvironment(scriptPath),
    stdio: ["pipe", "pipe", "pipe"],
  });
  pythonProcess = child;
  const reader = createInterface({ input: child.stdout });
  reader.on("line", line => {
    let response: WorkerResponse;
    try {
      response = JSON.parse(line) as WorkerResponse;
    } catch {
      logger.warn({ bytes: Buffer.byteLength(line, "utf8") }, "Argos worker returned a malformed response");
      return;
    }
    const pending = pendingRequests.get(response.id);
    if (!pending) return;
    clearTimeout(pending.timeout);
    pendingRequests.delete(response.id);
    recordResources(response);
    if (!response.ok) pending.reject(toTranslationError(response.reason));
    else pending.resolve(response);
  });
  child.stderr.on("data", (chunk: Buffer | string) => {
    const bytes = Buffer.byteLength(String(chunk), "utf8");
    if (bytes) logger.warn({ bytes }, "Argos worker emitted a diagnostic");
  });
  child.on("error", error => {
    if (pythonProcess === child) pythonProcess = undefined;
    logger.error({
      code: (error as NodeJS.ErrnoException).code ?? "unknown",
      executable: findPython(scriptPath),
      workerScript: scriptPath,
    }, "Could not start Argos worker");
    settlePending(new TranslationEngineError("engine_unavailable"));
  });
  child.on("exit", (code, signal) => {
    if (pythonProcess === child) pythonProcess = undefined;
    settlePending(new TranslationEngineError("engine_unavailable"));
    if (code !== 0 && !expectedWorkerExits.has(child)) logger.warn({ exitCode: code, signal }, "Argos worker exited");
  });
  return child;
}

function requestWorker(operation: "warmup" | "translate", text?: string): Promise<WorkerResponse> {
  if (pendingRequests.size >= MAX_PENDING_TRANSLATIONS) {
    return Promise.reject(new TranslationEngineError("engine_busy"));
  }
  let child: ChildProcessWithoutNullStreams;
  try {
    child = startPythonWorker();
  } catch (error) {
    return Promise.reject(error instanceof TranslationEngineError ? error : new TranslationEngineError("engine_unavailable"));
  }
  const id = ++nextRequestId;
  const timeoutMs = operation === "warmup" ? 5 * 60_000 : 90_000;
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      const pending = pendingRequests.get(id);
      if (!pending) return;
      pendingRequests.delete(id);
      pending.reject(new TranslationEngineError("timeout"));
      child.kill("SIGTERM");
    }, timeoutMs);
    pendingRequests.set(id, { resolve, reject, timeout });
    child.stdin.write(`${JSON.stringify({ id, op: operation, ...(text === undefined ? {} : { text }) })}\n`, error => {
      if (!error) return;
      const pending = pendingRequests.get(id);
      if (!pending) return;
      clearTimeout(pending.timeout);
      pendingRequests.delete(id);
      pending.reject(new TranslationEngineError("engine_unavailable"));
    });
  });
}

export async function warmTranslationModel(): Promise<void> {
  if (!warmupPromise) {
    logger.info("Checking the local Argos English-to-Arabic model");
    warmupPromise = requestWorker("warmup").then(() => {
      logger.info("Argos English-to-Arabic model is ready");
    }).finally(() => {
      warmupPromise = undefined;
    });
  }
  return warmupPromise;
}

export async function translateArgosChunk(text: string): Promise<string> {
  const response = await requestWorker("translate", text);
  if (typeof response.text !== "string" || !response.text.trim()) {
    throw new TranslationEngineError("invalid_translation");
  }
  return response.text;
}

export function argosWorkerStats() {
  return {
    running: Boolean(pythonProcess && pythonProcess.exitCode === null && !pythonProcess.killed),
    pid: pythonProcess?.pid ?? null,
    pendingRequests: pendingRequests.size,
    rssBytes: workerRssBytes,
    cpuSeconds: workerCpuSeconds,
  };
}

export async function stopTranslationEngine(): Promise<void> {
  const child = pythonProcess;
  pythonProcess = undefined;
  settlePending(new TranslationEngineError("engine_unavailable"));
  if (!child || child.exitCode !== null) return;
  expectedWorkerExits.add(child);
  child.kill("SIGTERM");
  await new Promise<void>(resolve => {
    const timeout = setTimeout(resolve, 1_500);
    child.once("exit", () => {
      clearTimeout(timeout);
      resolve();
    });
  });
  if (child.exitCode === null) child.kill("SIGKILL");
}
