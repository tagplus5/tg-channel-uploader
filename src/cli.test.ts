import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";

import {
  appendUploadEvent,
  collectFiles,
  extractChatsFromUpdates,
  filterPendingFiles,
  getTelegramRetryAfterSeconds,
  getTelegramUploadTarget,
  getUploadLogPath,
  loadEnvFile,
  parseArgs,
  parseDotEnv,
  readCompletedUploads,
} from "./cli";

const tempDirs: string[] = [];

async function makeTempDir() {
  const dir = await Bun.fileURLToPath(
    new URL(`../tmp-test-${crypto.randomUUID()}`, import.meta.url),
  );
  tempDirs.push(dir);
  await mkdir(dir, { recursive: true });
  return dir;
}

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

describe("parseArgs", () => {
  test("parses the upload command", () => {
    const result = parseArgs(
      ["bun", "src/cli.ts", "upload", "@my_channel", "./files"],
      { TELEGRAM_BOT_TOKEN: "123:abc" },
    );

    expect(result).toEqual({
      command: "upload",
      token: "123:abc",
      channelId: "@my_channel",
      folderPath: "./files",
      delayMs: 3_200,
    });
  });

  test("keeps the old positional upload form working", () => {
    const result = parseArgs(
      ["bun", "src/cli.ts", "@my_channel", "./files"],
      { TELEGRAM_BOT_TOKEN: "123:abc" },
    );

    expect(result.command).toBe("upload");
  });

  test("parses custom upload delay from CLI option", () => {
    const result = parseArgs(
      [
        "bun",
        "src/cli.ts",
        "upload",
        "@my_channel",
        "./files",
        "--delay-ms",
        "5000",
      ],
      { TELEGRAM_BOT_TOKEN: "123:abc" },
    );

    expect(result).toMatchObject({
      command: "upload",
      delayMs: 5_000,
    });
  });

  test("parses custom upload delay from env", () => {
    const result = parseArgs(
      ["bun", "src/cli.ts", "upload", "@my_channel", "./files"],
      {
        TELEGRAM_BOT_TOKEN: "123:abc",
        TELEGRAM_UPLOAD_DELAY_MS: "7000",
      },
    );

    expect(result).toMatchObject({
      command: "upload",
      delayMs: 7_000,
    });
  });

  test("parses the get-updates command", () => {
    const result = parseArgs(["bun", "src/cli.ts", "get-updates"], {
      TELEGRAM_BOT_TOKEN: "123:abc",
    });

    expect(result).toEqual({
      command: "get-updates",
      token: "123:abc",
      raw: false,
    });
  });

  test("parses raw output for the get-updates command", () => {
    const result = parseArgs(["bun", "src/cli.ts", "get-updates", "--raw"], {
      TELEGRAM_BOT_TOKEN: "123:abc",
    });

    expect(result).toMatchObject({
      command: "get-updates",
      raw: true,
    });
  });

  test("throws a useful message when token is missing", () => {
    expect(() =>
      parseArgs(["bun", "src/cli.ts", "upload", "@my_channel", "./files"], {}),
    ).toThrow("TELEGRAM_BOT_TOKEN");
  });

  test("throws a useful message when required positional args are missing", () => {
    expect(() =>
      parseArgs(["bun", "src/cli.ts", "upload", "@my_channel"], {
        TELEGRAM_BOT_TOKEN: "123:abc",
      }),
    ).toThrow("Usage:");
  });
});

describe("env loading", () => {
  test("parses TELEGRAM_BOT_TOKEN from dotenv content", () => {
    expect(parseDotEnv("TELEGRAM_BOT_TOKEN=123:abc\nOTHER=value")).toEqual({
      TELEGRAM_BOT_TOKEN: "123:abc",
      OTHER: "value",
    });
  });

  test("loads .env from the current working directory", async () => {
    const root = await makeTempDir();
    await writeFile(join(root, ".env"), "TELEGRAM_BOT_TOKEN=from-file\n");

    await expect(loadEnvFile(root)).resolves.toEqual({
      TELEGRAM_BOT_TOKEN: "from-file",
    });
  });
});

describe("extractChatsFromUpdates", () => {
  test("finds unique chats from channel posts and messages", () => {
    const chats = extractChatsFromUpdates([
      {
        update_id: 1,
        channel_post: {
          chat: {
            id: -1001234567890,
            type: "channel",
            title: "Uploads",
            username: "uploads",
          },
        },
      },
      {
        update_id: 2,
        message: {
          chat: {
            id: 42,
            type: "private",
            first_name: "Alex",
          },
        },
      },
      {
        update_id: 3,
        edited_channel_post: {
          chat: {
            id: -1001234567890,
            type: "channel",
            title: "Uploads",
          },
        },
      },
    ]);

    expect(chats).toEqual([
      {
        id: "-1001234567890",
        type: "channel",
        title: "Uploads",
        username: "uploads",
      },
      {
        id: "42",
        type: "private",
        title: "Alex",
        username: "",
      },
    ]);
  });
});

describe("getTelegramRetryAfterSeconds", () => {
  test("extracts retry_after from Telegram 429 response body", () => {
    expect(
      getTelegramRetryAfterSeconds(
        'Telegram API returned HTTP 429: {"ok":false,"error_code":429,"description":"Too Many Requests: retry after 37","parameters":{"retry_after":37}}',
      ),
    ).toBe(37);
  });

  test("returns null for non-rate-limit errors", () => {
    expect(getTelegramRetryAfterSeconds("Telegram API returned HTTP 400")).toBe(
      null,
    );
  });
});

describe("getTelegramUploadTarget", () => {
  test("sends mp3 and m4a files as audio", () => {
    expect(getTelegramUploadTarget("track.mp3")).toEqual({
      method: "sendAudio",
      fileField: "audio",
    });
    expect(getTelegramUploadTarget("track.M4A")).toEqual({
      method: "sendAudio",
      fileField: "audio",
    });
  });

  test("sends other files as documents", () => {
    expect(getTelegramUploadTarget("book.pdf")).toEqual({
      method: "sendDocument",
      fileField: "document",
    });
  });
});

describe("collectFiles", () => {
  test("collects only files recursively in deterministic path order", async () => {
    const root = await makeTempDir();
    await mkdir(join(root, "nested"), { recursive: true });
    await writeFile(join(root, "z.txt"), "z");
    await writeFile(join(root, "a.txt"), "a");
    await writeFile(join(root, "nested", "b.txt"), "b");

    const files = await collectFiles(root);

    expect(files.map((file) => file.relativePath)).toEqual([
      "a.txt",
      "nested/b.txt",
      "z.txt",
    ]);
    expect(files.map((file) => file.size)).toEqual([1, 1, 1]);
  });

  test("throws when the folder does not contain files", async () => {
    const root = await makeTempDir();

    await expect(collectFiles(root)).rejects.toThrow("No files found");
  });
});

describe("upload event log", () => {
  test("uses a stable log path for the same channel and folder", async () => {
    const root = await makeTempDir();

    expect(getUploadLogPath("@channel", root)).toBe(
      getUploadLogPath("@channel", root),
    );
    expect(getUploadLogPath("@channel", root)).toContain(".tg-channel-uploader");
    expect(getUploadLogPath("@channel", root)).not.toBe(
      getUploadLogPath("@other", root),
    );
  });

  test("loads completed uploads and keeps pending files for resume", async () => {
    const root = await makeTempDir();
    const logPath = getUploadLogPath("@channel", root, root);
    const uploadedFile = {
      absolutePath: join(root, "a.txt"),
      relativePath: "a.txt",
      name: "a.txt",
      size: 10,
      mtimeMs: 1000,
      uploadMethod: "sendDocument",
    };
    const pendingFile = {
      absolutePath: join(root, "b.txt"),
      relativePath: "b.txt",
      name: "b.txt",
      size: 20,
      mtimeMs: 2000,
      uploadMethod: "sendDocument",
    };

    await appendUploadEvent(logPath, {
      type: "started",
      at: "2026-04-30T10:00:00.000Z",
      channelId: "@channel",
      folderPath: root,
      file: uploadedFile,
    });
    await appendUploadEvent(logPath, {
      type: "completed",
      at: "2026-04-30T10:00:01.000Z",
      channelId: "@channel",
      folderPath: root,
      file: uploadedFile,
    });

    const completed = await readCompletedUploads(logPath);
    const pending = filterPendingFiles([uploadedFile, pendingFile], completed);

    expect(pending).toEqual([pendingFile]);
  });

  test("does not skip a changed file with the same relative path", async () => {
    const root = await makeTempDir();
    const completed = new Map([
      [
        "a.txt",
        {
          relativePath: "a.txt",
          size: 10,
          mtimeMs: 1000,
          uploadMethod: "sendAudio",
        },
      ],
    ]);
    const changedFile = {
      absolutePath: join(root, "a.txt"),
      relativePath: "a.txt",
      name: "a.txt",
      size: 11,
      mtimeMs: 1000,
      uploadMethod: "sendAudio",
    };

    expect(filterPendingFiles([changedFile], completed)).toEqual([changedFile]);
  });

  test("does not skip an mp3 that was previously uploaded as document", async () => {
    const root = await makeTempDir();
    const completed = new Map([
      [
        "track.mp3",
        {
          relativePath: "track.mp3",
          size: 10,
          mtimeMs: 1000,
          uploadMethod: "sendDocument",
        },
      ],
    ]);
    const audioFile = {
      absolutePath: join(root, "track.mp3"),
      relativePath: "track.mp3",
      name: "track.mp3",
      size: 10,
      mtimeMs: 1000,
      uploadMethod: "sendAudio",
    };

    expect(filterPendingFiles([audioFile], completed)).toEqual([audioFile]);
  });
});
