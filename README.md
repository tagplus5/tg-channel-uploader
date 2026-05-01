# tg-channel-uploader

A small Bun CLI for uploading a local folder to a Telegram channel through a bot.

It is built for large, interruption-prone uploads: files are sent sequentially, Telegram rate limits are respected, MP3/M4A files are sent as playable audio, and a local event log lets you resume after a crash or network failure.

## Features

- Upload every file from a folder to a Telegram channel.
- Send files sequentially to avoid burst spam.
- Resume interrupted uploads with a per-channel/per-folder event log.
- Show current-file and total progress bars.
- Send `.mp3` and `.m4a` through Telegram `sendAudio` so clients show the music player.
- Send other files through `sendDocument`.
- Retry Telegram `429 Too Many Requests` responses using `retry_after`.
- Discover channel ids with a built-in `getUpdates` command.

## Requirements

- [Bun](https://bun.sh)
- A Telegram bot token
- The bot added to the target channel as an admin

## Setup

Install dependencies:

```bash
bun install
```

Create `.env`:

```bash
TELEGRAM_BOT_TOKEN=123456:replace-me

# Optional. Defaults to 3200 ms to stay under Telegram chat/group rate limits.
TELEGRAM_UPLOAD_DELAY_MS=3200
```

## Upload A Folder

Use a public channel username:

```bash
bun run upload -- @channel_name ./files
```

Or use a numeric channel id:

```bash
bun run upload -- -1001234567890 /absolute/path/to/files
```

Override the delay between files when needed:

```bash
bun run upload -- -1001234567890 ./files --delay-ms 5000
```

## Resume Behavior

Upload progress is tracked in append-only JSONL logs under:

```text
.tg-channel-uploader/logs/
```

Each log is tied to a specific `channel-id` and resolved `folder-path`. On the next run with the same channel and folder, the CLI skips files that already have a `completed` event with the same:

- relative path
- file size
- modified time
- Telegram upload method

If the process stops during a file upload, that file is retried on the next run because it has no `completed` event. If a local file changes, it is uploaded again.

To restart from scratch, delete the matching log file from `.tg-channel-uploader/logs/` or remove the whole `.tg-channel-uploader/` directory.

## Telegram Rate Limits

Telegram's bot FAQ recommends avoiding more than one message per second to a single chat and notes a group limit of about 20 messages per minute. The default delay is `3200` ms between successful uploads.

If Telegram still returns `Too Many Requests`, the CLI waits for `retry_after + 1` seconds and retries the same file.

## Find A Channel Id

Add the bot to the channel as an admin, then publish a new message in that channel.

Run:

```bash
bun run updates
```

Example output:

```text
Received 1 update(s).
Chats found:
- -1001234567890 [channel] @channel_name Channel title
```

Use the printed id as the upload target:

```bash
bun run upload -- -1001234567890 ./files
```

Inspect the raw Telegram response:

```bash
bun run updates -- --raw
```

`getUpdates` does not work while the bot has an active webhook. If no updates appear, send a new channel message and make sure the webhook is disabled with Telegram `deleteWebhook`.

## Commands

```bash
bun run upload -- <channel-id> <folder-path>
bun run updates
bun test
bun run typecheck
```

## Development

```bash
bun install
bun test
bun run typecheck
```

## License

MIT. See [LICENSE](LICENSE).
