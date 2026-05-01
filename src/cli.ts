#!/usr/bin/env bun

import { createReadStream } from "node:fs";
import { appendFile, mkdir, readFile, readdir, stat } from "node:fs/promises";
import { createHash } from "node:crypto";
import { request } from "node:https";
import { basename, dirname, extname, join, relative, resolve, sep } from "node:path";
import { clearLine, cursorTo, moveCursor } from "node:readline";

const TELEGRAM_UPLOAD_LIMIT_BYTES = 50 * 1024 * 1024;
const DEFAULT_UPLOAD_DELAY_MS = 3_200;

type BaseCliConfig = {
  token: string;
};

export type UploadCommand = BaseCliConfig & {
  command: "upload";
  channelId: string;
  folderPath: string;
  delayMs: number;
};

export type GetUpdatesCommand = BaseCliConfig & {
  command: "get-updates";
  raw: boolean;
};

export type CliConfig = UploadCommand | GetUpdatesCommand;

export type UploadFile = {
  absolutePath: string;
  relativePath: string;
  name: string;
  size: number;
  mtimeMs: number;
  uploadMethod: string;
};

export type UploadFileSnapshot = Pick<
  UploadFile,
  "relativePath" | "size" | "mtimeMs" | "uploadMethod"
>;

export type UploadEvent = {
  type: "started" | "completed";
  at: string;
  channelId: string;
  folderPath: string;
  file: UploadFileSnapshot;
};

export function parseArgs(
  argv: string[],
  env: Record<string, string | undefined>,
): CliConfig {
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  const args = argv.slice(2);

  if (!token) {
    throw new Error("Missing TELEGRAM_BOT_TOKEN in .env.");
  }

  const [commandOrChannel, firstValue, secondValue] = args;

  if (commandOrChannel === "get-updates" || commandOrChannel === "updates") {
    return {
      command: "get-updates",
      token,
      raw: args.includes("--raw"),
    };
  }

  const isExplicitUpload = commandOrChannel === "upload";
  const channelId = isExplicitUpload ? firstValue : commandOrChannel;
  const folderPath = isExplicitUpload ? secondValue : firstValue;
  const optionArgs = isExplicitUpload ? args.slice(3) : args.slice(2);

  if (commandOrChannel && !isExplicitUpload && commandOrChannel.startsWith("-")) {
    throw new Error(usage());
  }

  if (!channelId || !folderPath) {
    throw new Error(usage());
  }

  return {
    command: "upload",
    token,
    channelId,
    folderPath,
    delayMs: parseDelayMs(optionArgs, env),
  };
}

function usage() {
  return (
    "Usage:\n" +
    "  bun run upload -- <channel-id> <folder-path>\n" +
    "  bun run upload -- <channel-id> <folder-path> --delay-ms 5000\n" +
    "  bun run start -- upload <channel-id> <folder-path>\n" +
    "  bun run updates\n" +
    "  bun run updates -- --raw"
  );
}

function parseDelayMs(
  args: string[],
  env: Record<string, string | undefined>,
): number {
  const optionIndex = args.indexOf("--delay-ms");
  const rawValue =
    optionIndex === -1 ? env.TELEGRAM_UPLOAD_DELAY_MS : args[optionIndex + 1];

  if (!rawValue) {
    return DEFAULT_UPLOAD_DELAY_MS;
  }

  const value = Number(rawValue);

  if (!Number.isFinite(value) || value < 0) {
    throw new Error(`Invalid upload delay: ${rawValue}`);
  }

  return Math.round(value);
}

export async function loadEnvFile(
  cwd = process.cwd(),
): Promise<Record<string, string>> {
  const envPath = join(cwd, ".env");
  const content = await readFile(envPath, "utf8").catch((error) => {
    if (error && typeof error === "object" && "code" in error) {
      if (error.code === "ENOENT") {
        return "";
      }
    }

    throw error;
  });

  return parseDotEnv(content);
}

export function parseDotEnv(content: string): Record<string, string> {
  const env: Record<string, string> = {};

  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();

    if (!line || line.startsWith("#")) {
      continue;
    }

    const separatorIndex = line.indexOf("=");
    if (separatorIndex === -1) {
      continue;
    }

    const key = line.slice(0, separatorIndex).trim();
    const rawValue = line.slice(separatorIndex + 1).trim();

    if (!key) {
      continue;
    }

    env[key] = unquoteDotEnvValue(rawValue);
  }

  return env;
}

function unquoteDotEnvValue(value: string) {
  if (
    (value.startsWith('"') && value.endsWith('"')) ||
    (value.startsWith("'") && value.endsWith("'"))
  ) {
    return value.slice(1, -1);
  }

  return value;
}

export async function collectFiles(folderPath: string): Promise<UploadFile[]> {
  const root = resolve(folderPath);
  const rootStat = await stat(root).catch(() => {
    throw new Error(`Folder does not exist: ${folderPath}`);
  });

  if (!rootStat.isDirectory()) {
    throw new Error(`Path is not a folder: ${folderPath}`);
  }

  const files = await walkFiles(root, root);

  if (files.length === 0) {
    throw new Error(`No files found in folder: ${folderPath}`);
  }

  return files.sort((left, right) =>
    left.relativePath.localeCompare(right.relativePath),
  );
}

async function walkFiles(root: string, current: string): Promise<UploadFile[]> {
  const entries = await readdir(current, { withFileTypes: true });
  const result: UploadFile[] = [];

  for (const entry of entries) {
    const absolutePath = join(current, entry.name);

    if (entry.isDirectory()) {
      result.push(...(await walkFiles(root, absolutePath)));
      continue;
    }

    if (!entry.isFile()) {
      continue;
    }

    const fileStat = await stat(absolutePath);
    const relativePath = relative(root, absolutePath).split(sep).join("/");

    result.push({
      absolutePath,
      relativePath,
      name: basename(absolutePath),
      size: fileStat.size,
      mtimeMs: Math.trunc(fileStat.mtimeMs),
      uploadMethod: getTelegramUploadTarget(entry.name).method,
    });
  }

  return result;
}

export function getUploadLogPath(
  channelId: string,
  folderPath: string,
  cwd = process.cwd(),
) {
  const resolvedFolderPath = resolve(folderPath);
  const digest = createHash("sha256")
    .update(channelId)
    .update("\0")
    .update(resolvedFolderPath)
    .digest("hex")
    .slice(0, 16);

  return join(cwd, ".tg-channel-uploader", "logs", `${digest}.jsonl`);
}

export async function appendUploadEvent(logPath: string, event: UploadEvent) {
  await mkdir(dirname(logPath), { recursive: true });
  await appendFile(logPath, `${JSON.stringify(event)}\n`, "utf8");
}

export async function readCompletedUploads(
  logPath: string,
): Promise<Map<string, UploadFileSnapshot>> {
  const content = await readFile(logPath, "utf8").catch((error) => {
    if (error && typeof error === "object" && "code" in error) {
      if (error.code === "ENOENT") {
        return "";
      }
    }

    throw error;
  });
  const completed = new Map<string, UploadFileSnapshot>();

  for (const line of content.split(/\r?\n/)) {
    if (!line.trim()) {
      continue;
    }

    const event = parseUploadEvent(line);
    if (!event || event.type !== "completed") {
      continue;
    }

    completed.set(event.file.relativePath, event.file);
  }

  return completed;
}

export function filterPendingFiles(
  files: UploadFile[],
  completed: Map<string, UploadFileSnapshot>,
) {
  return files.filter((file) => {
    const completedFile = completed.get(file.relativePath);

    return (
      !completedFile ||
      completedFile.size !== file.size ||
      completedFile.mtimeMs !== file.mtimeMs ||
      completedFile.uploadMethod !== file.uploadMethod
    );
  });
}

function parseUploadEvent(line: string): UploadEvent | null {
  try {
    const value = JSON.parse(line);

    if (
      !value ||
      typeof value !== "object" ||
      (value.type !== "started" && value.type !== "completed") ||
      typeof value.at !== "string" ||
      typeof value.channelId !== "string" ||
      typeof value.folderPath !== "string" ||
      !isUploadFileSnapshot(value.file)
    ) {
      return null;
    }

    return value;
  } catch {
    return null;
  }
}

function isUploadFileSnapshot(value: unknown): value is UploadFileSnapshot {
  if (!value || typeof value !== "object") {
    return false;
  }

  return (
    "relativePath" in value &&
    "size" in value &&
    "mtimeMs" in value &&
    "uploadMethod" in value &&
    typeof value.relativePath === "string" &&
    typeof value.size === "number" &&
    typeof value.mtimeMs === "number" &&
    typeof value.uploadMethod === "string"
  );
}

type UploadDocumentOptions = {
  token: string;
  channelId: string;
  file: UploadFile;
  onProgress: (sentBytes: number) => void;
};

type UploadWithRetryOptions = UploadDocumentOptions & {
  onRateLimit: (retryAfterSeconds: number, attempt: number) => void;
};

async function uploadDocumentWithRetry({
  onRateLimit,
  ...options
}: UploadWithRetryOptions): Promise<void> {
  let attempt = 1;

  while (true) {
    try {
      await uploadDocument(options);
      return;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const retryAfterSeconds = getTelegramRetryAfterSeconds(message);

      if (retryAfterSeconds === null) {
        throw error;
      }

      onRateLimit(retryAfterSeconds, attempt);
      await sleep((retryAfterSeconds + 1) * 1000);
      options.onProgress(0);
      attempt += 1;
    }
  }
}

async function uploadDocument({
  token,
  channelId,
  file,
  onProgress,
}: UploadDocumentOptions): Promise<void> {
  const uploadTarget = getTelegramUploadTarget(file.name);
  const boundary = `----tg-channel-uploader-${crypto.randomUUID()}`;
  const chatPart = multipartField(boundary, "chat_id", channelId);
  const documentHeader = multipartFileHeader(
    boundary,
    uploadTarget.fileField,
    file.name,
  );
  const closingBoundary = `\r\n--${boundary}--\r\n`;
  const contentLength =
    Buffer.byteLength(chatPart) +
    Buffer.byteLength(documentHeader) +
    file.size +
    Buffer.byteLength(closingBoundary);

  await new Promise<void>((resolvePromise, reject) => {
    const url = new URL(
      `https://api.telegram.org/bot${token}/${uploadTarget.method}`,
    );
    const req = request(
      url,
      {
        method: "POST",
        headers: {
          "Content-Type": `multipart/form-data; boundary=${boundary}`,
          "Content-Length": String(contentLength),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];

        res.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
        res.on("end", () => {
          const body = Buffer.concat(chunks).toString("utf8");

          if (!res.statusCode || res.statusCode >= 400) {
            reject(
              new Error(
                `Telegram API returned HTTP ${res.statusCode ?? "unknown"}: ${body}`,
              ),
            );
            return;
          }

          const payload = safeParseTelegramResponse(body);
          if (!payload.ok) {
            reject(
              new Error(
                `Telegram API rejected ${file.relativePath}: ${payload.description ?? body}`,
              ),
            );
            return;
          }

          resolvePromise();
        });
      },
    );

    req.on("error", reject);
    req.write(chatPart);
    req.write(documentHeader);

    const stream = createReadStream(file.absolutePath);
    let sentBytes = 0;

    stream.on("data", (chunk) => {
      sentBytes += chunk.length;
      onProgress(sentBytes);
    });
    stream.on("error", (error) => {
      req.destroy(error);
      reject(error);
    });
    stream.on("end", () => {
      req.write(closingBoundary);
      req.end();
    });
    stream.pipe(req, { end: false });
  });
}

export function getTelegramUploadTarget(filename: string) {
  const extension = extname(filename).toLowerCase();

  if (extension === ".mp3" || extension === ".m4a") {
    return {
      method: "sendAudio",
      fileField: "audio",
    };
  }

  return {
    method: "sendDocument",
    fileField: "document",
  };
}

export function getTelegramRetryAfterSeconds(message: string): number | null {
  const bodyStart = message.indexOf("{");

  if (bodyStart === -1 || !message.includes("HTTP 429")) {
    return null;
  }

  try {
    const payload = JSON.parse(message.slice(bodyStart));
    const retryAfter = payload?.parameters?.retry_after;
    return Number.isInteger(retryAfter) && retryAfter > 0 ? retryAfter : null;
  } catch {
    return null;
  }
}

function sleep(milliseconds: number) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, milliseconds));
}

function multipartField(boundary: string, name: string, value: string) {
  return `--${boundary}\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
}

function multipartFileHeader(boundary: string, name: string, filename: string) {
  return (
    `--${boundary}\r\n` +
    `Content-Disposition: form-data; name="${name}"; filename="${escapeMultipartValue(filename)}"\r\n` +
    "Content-Type: application/octet-stream\r\n\r\n"
  );
}

function escapeMultipartValue(value: string) {
  return value.replaceAll("\\", "\\\\").replaceAll('"', '\\"');
}

function safeParseTelegramResponse(body: string): {
  ok: boolean;
  description?: string;
} {
  try {
    const value = JSON.parse(body);
    return {
      ok: Boolean(value.ok),
      description:
        typeof value.description === "string" ? value.description : undefined,
    };
  } catch {
    return { ok: false, description: body };
  }
}

type TelegramUpdate = Record<string, unknown>;

type ChatSummary = {
  id: string;
  type: string;
  title: string;
  username: string;
};

async function getUpdates(token: string): Promise<TelegramUpdate[]> {
  const url = new URL(`https://api.telegram.org/bot${token}/getUpdates`);
  url.searchParams.set("limit", "100");
  url.searchParams.set("timeout", "0");
  url.searchParams.set(
    "allowed_updates",
    JSON.stringify(["message", "channel_post", "edited_channel_post"]),
  );

  const response = await fetch(url).catch((error) => {
    throw new Error(
      `Could not call Telegram getUpdates: ${error instanceof Error ? error.message : String(error)}`,
    );
  });
  const body = await response.text();

  if (!response.ok) {
    throw new Error(`Telegram API returned HTTP ${response.status}: ${body}`);
  }

  const payload = safeParseTelegramResult(body);

  if (!payload.ok) {
    throw new Error(`Telegram API rejected getUpdates: ${payload.description}`);
  }

  if (!Array.isArray(payload.result)) {
    throw new Error("Telegram API returned getUpdates result in an unexpected format.");
  }

  return payload.result.filter(isTelegramUpdate);
}

function safeParseTelegramResult(body: string): {
  ok: boolean;
  description?: string;
  result?: unknown;
} {
  try {
    const value = JSON.parse(body);

    return {
      ok: Boolean(value.ok),
      description:
        typeof value.description === "string" ? value.description : body,
      result: value.result,
    };
  } catch {
    return { ok: false, description: body };
  }
}

function isTelegramUpdate(value: unknown): value is TelegramUpdate {
  return Boolean(value && typeof value === "object");
}

export function extractChatsFromUpdates(updates: TelegramUpdate[]): ChatSummary[] {
  const chats = new Map<string, ChatSummary>();

  for (const update of updates) {
    for (const field of [
      "message",
      "edited_message",
      "channel_post",
      "edited_channel_post",
    ]) {
      const chat = getChatFromUpdateField(update[field]);

      if (!chat || chats.has(chat.id)) {
        continue;
      }

      chats.set(chat.id, chat);
    }
  }

  return [...chats.values()];
}

function getChatFromUpdateField(value: unknown): ChatSummary | null {
  if (!value || typeof value !== "object" || !("chat" in value)) {
    return null;
  }

  const chat = value.chat;
  if (!chat || typeof chat !== "object") {
    return null;
  }

  if (!("id" in chat) || !("type" in chat)) {
    return null;
  }

  const id = chat.id;
  const type = chat.type;

  if (
    (typeof id !== "number" && typeof id !== "string") ||
    typeof type !== "string"
  ) {
    return null;
  }

  const title = readString(chat, "title") || readString(chat, "first_name");
  const username = readString(chat, "username");

  return {
    id: String(id),
    type,
    title,
    username,
  };
}

function readString(value: object, key: string) {
  if (!(key in value)) {
    return "";
  }

  const field = value[key as keyof typeof value];
  return typeof field === "string" ? field : "";
}

function printUpdatesSummary(updates: TelegramUpdate[]) {
  const chats = extractChatsFromUpdates(updates);

  process.stdout.write(`Received ${updates.length} update(s).\n`);

  if (chats.length === 0) {
    process.stdout.write(
      "No chats found. Send a new message to the channel, then run this command again.\n" +
        "If the bot has a webhook, delete it first with Telegram deleteWebhook.\n",
    );
    return;
  }

  process.stdout.write("Chats found:\n");

  for (const chat of chats) {
    const username = chat.username ? ` @${chat.username}` : "";
    const title = chat.title ? ` ${chat.title}` : "";
    process.stdout.write(`- ${chat.id} [${chat.type}]${username}${title}\n`);
  }
}

class ProgressRenderer {
  private readonly isInteractive = process.stderr.isTTY;
  private initialized = false;

  constructor(
    private readonly totalBytes: number,
    private completedBytes = 0,
  ) {}

  startFile(file: UploadFile, index: number, totalFiles: number) {
    this.render(file, index, totalFiles, 0);
  }

  update(file: UploadFile, index: number, totalFiles: number, fileBytes: number) {
    this.render(file, index, totalFiles, fileBytes);
  }

  completeFile(file: UploadFile, index: number, totalFiles: number) {
    this.completedBytes += file.size;
    this.render(file, index, totalFiles, file.size);
  }

  finish() {
    if (this.isInteractive && this.initialized) {
      process.stderr.write("\n");
    }
  }

  private render(
    file: UploadFile,
    index: number,
    totalFiles: number,
    fileBytes: number,
  ) {
    const totalSent = this.completedBytes + fileBytes;
    const lines = [
      `File ${index}/${totalFiles} ${bar(fileBytes, file.size)} ${formatBytes(fileBytes)}/${formatBytes(file.size)} ${file.relativePath}`,
      `Total        ${bar(totalSent, this.totalBytes)} ${formatBytes(totalSent)}/${formatBytes(this.totalBytes)}`,
    ];

    if (!this.isInteractive) {
      process.stderr.write(`${lines.join("\n")}\n`);
      return;
    }

    if (this.initialized) {
      moveCursor(process.stderr, 0, -2);
    }

    for (const line of lines) {
      clearLine(process.stderr, 0);
      cursorTo(process.stderr, 0);
      process.stderr.write(`${line}\n`);
    }

    this.initialized = true;
  }
}

function bar(current: number, total: number) {
  const width = 24;
  const ratio = total === 0 ? 1 : Math.min(current / total, 1);
  const done = Math.round(ratio * width);
  return `[${"=".repeat(done)}${" ".repeat(width - done)}] ${(ratio * 100)
    .toFixed(1)
    .padStart(5)}%`;
}

function formatBytes(bytes: number) {
  const units = ["B", "KB", "MB", "GB"];
  let value = bytes;
  let unitIndex = 0;

  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }

  return `${value.toFixed(unitIndex === 0 ? 0 : 1)} ${units[unitIndex]}`;
}

async function main() {
  const fileEnv = await loadEnvFile();
  const config = parseArgs(process.argv, { ...fileEnv, ...process.env });

  if (config.command === "get-updates") {
    const updates = await getUpdates(config.token);

    if (config.raw) {
      process.stdout.write(`${JSON.stringify(updates, null, 2)}\n`);
      return;
    }

    printUpdatesSummary(updates);
    return;
  }

  const files = await collectFiles(config.folderPath);
  const tooLarge = files.filter((file) => file.size > TELEGRAM_UPLOAD_LIMIT_BYTES);

  if (tooLarge.length > 0) {
    throw new Error(
      "Telegram Bot API accepts uploaded documents up to 50 MB. Too large:\n" +
        tooLarge
          .map((file) => `- ${file.relativePath} (${formatBytes(file.size)})`)
          .join("\n"),
    );
  }

  const folderPath = resolve(config.folderPath);
  const uploadLogPath = getUploadLogPath(config.channelId, folderPath);
  const completedUploads = await readCompletedUploads(uploadLogPath);
  const pendingFiles = filterPendingFiles(files, completedUploads);
  const skippedCount = files.length - pendingFiles.length;

  if (skippedCount > 0) {
    process.stderr.write(
      `Resume log: skipped ${skippedCount} already uploaded file(s).\n` +
        `Log: ${uploadLogPath}\n`,
    );
  } else {
    process.stderr.write(`Resume log: ${uploadLogPath}\n`);
  }

  if (pendingFiles.length === 0) {
    process.stderr.write("All files are already marked as uploaded for this channel/folder.\n");
    return;
  }

  const totalBytes = pendingFiles.reduce((sum, file) => sum + file.size, 0);
  const progress = new ProgressRenderer(totalBytes);

  try {
    for (const [index, file] of pendingFiles.entries()) {
      const fileNumber = index + 1;
      progress.startFile(file, fileNumber, pendingFiles.length);
      await appendUploadEvent(uploadLogPath, {
        type: "started",
        at: new Date().toISOString(),
        channelId: config.channelId,
        folderPath,
        file,
      });
      await uploadDocumentWithRetry({
        token: config.token,
        channelId: config.channelId,
        file,
        onProgress: (sentBytes) =>
          progress.update(file, fileNumber, pendingFiles.length, sentBytes),
        onRateLimit: (retryAfterSeconds, attempt) => {
          progress.update(file, fileNumber, pendingFiles.length, 0);
          process.stderr.write(
            `Telegram rate limit for ${file.relativePath}. Waiting ${retryAfterSeconds + 1}s before retry ${attempt + 1}.\n`,
          );
        },
      });
      await appendUploadEvent(uploadLogPath, {
        type: "completed",
        at: new Date().toISOString(),
        channelId: config.channelId,
        folderPath,
        file,
      });
      progress.completeFile(file, fileNumber, pendingFiles.length);

      if (fileNumber < pendingFiles.length && config.delayMs > 0) {
        process.stderr.write(
          `Waiting ${(config.delayMs / 1000).toFixed(1)}s before next file to respect Telegram rate limits.\n`,
        );
        await sleep(config.delayMs);
      }
    }
  } finally {
    progress.finish();
  }

  process.stderr.write(`Uploaded ${pendingFiles.length} file(s).\n`);
}

if (import.meta.main) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : error}\n`);
    process.exit(1);
  });
}
