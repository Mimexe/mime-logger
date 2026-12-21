import {
  closeSync,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeSync,
} from "fs";
import { basename, dirname, extname, join, parse, resolve } from "path";
import ansis, { Ansis } from "ansis";
import { formatError, formatMessage } from "./formatter.js";
import { Formats } from "./presets.js";
import {
  LogLevel,
  type FileOutputOptions,
  type FormatFn,
  type FormatObject,
  type OutputTarget,
} from "./types.js";

export type WriteFn = (message: string, obj: FormatObject) => void;

export interface OutputOptions {
  format?: string | FormatFn;
  stderr?: boolean;
  showStack?: boolean;
}

export interface Output {
  /** Write one log line to every target. */
  write: WriteFn;
  /** Like `write`, but console targets get the message without a trailing newline (`logger.write()`). */
  writeRaw: WriteFn;
  /** Close the files this output has open. */
  close(): void;
}

// ─── file sinks ──────────────────────────────────────────────────────────────

interface FileSink {
  fd: number;
  /** Resolved path before the rotation index (`logs/app.log`). */
  base: string;
  /** File actually written (`logs/app.log` or `logs/app.2.log`). */
  path: string;
  index: number;
  /** Bytes in the file, pending ones included. */
  size: number;
  /** The `path` option, for error messages. */
  label: string;
  pending: string[];
  pendingBytes: number;
  flushScheduled: boolean;
}

/** Pending data is written at once past this size. */
const MAX_PENDING_BYTES = 64 * 1024;

const sinks = new Map<string, FileSink>();
const failingTargets = new Set<string>();
let exitHookInstalled = false;

/** A disk or permission problem must not crash the app: warn once per target until it works again. */
function reportWriteError(label: string, err: unknown) {
  if (failingTargets.has(label)) return;
  failingTargets.add(label);
  process.stderr.write(
    `mime-logger: cannot write to "${label}": ${(err as Error).message}\n`,
  );
}

function flushSink(sink: FileSink) {
  if (sink.pendingBytes === 0) return;
  const data = sink.pending.join("");
  sink.pending = [];
  sink.pendingBytes = 0;
  try {
    writeSync(sink.fd, data);
    failingTargets.delete(sink.label);
  } catch (err) {
    reportWriteError(sink.label, err);
  }
}

function scheduleFlush(sink: FileSink) {
  if (sink.flushScheduled) return;
  sink.flushScheduled = true;
  setImmediate(() => {
    sink.flushScheduled = false;
    flushSink(sink);
  });
}

function closeSink(key: string) {
  const sink = sinks.get(key);
  if (!sink) return;
  sinks.delete(key);
  flushSink(sink);
  try {
    closeSync(sink.fd);
  } catch {
    // already closed
  }
}

/** Write pending lines and close every log file opened by any logger. */
export function closeAll() {
  for (const key of [...sinks.keys()]) closeSink(key);
}

// test only
export function _clearCaches() {
  closeAll();
}

const SIZE_UNITS: Record<string, number> = {
  b: 1,
  kb: 1024,
  k: 1024,
  mb: 1024 ** 2,
  m: 1024 ** 2,
  gb: 1024 ** 3,
  g: 1024 ** 3,
};

export function parseSize(size: number | string | undefined): number {
  if (size == null) return 0;
  if (typeof size === "number") return size;
  const match = size.trim().match(/^(\d+(?:\.\d+)?)\s*([a-z]*)$/i);
  const unit = SIZE_UNITS[(match?.[2] || "b").toLowerCase()];
  if (!match || unit == null) throw new Error(`Invalid maxSize: "${size}"`);
  return Math.floor(parseFloat(match[1]) * unit);
}

/** logs/app.log + 2 → logs/app.2.log */
function withIndex(path: string, index: number): string {
  if (index === 0) return path;
  const ext = extname(path);
  return `${path.slice(0, path.length - ext.length)}.${index}${ext}`;
}

function resolveFilePath(template: string): string {
  const now = new Date();
  const year = now.getFullYear().toString();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return template
    .replace("{year}", year)
    .replace("{month}", month)
    .replace("{day}", day)
    .replace("{date}", `${year}-${month}-${day}`)
    .replace("{hour}", String(now.getHours()).padStart(2, "0"))
    .replace("{minutes}", String(now.getMinutes()).padStart(2, "0"))
    .replace("{seconds}", String(now.getSeconds()).padStart(2, "0"))
    .replace("{ms}", String(now.getMilliseconds()).padStart(3, "0"));
}

const TOKEN_RE = /(\{(?:year|month|day|date|hour|minutes|seconds|ms)\})/;

/** Regex matching the file names a template can produce, rotated ones included. */
function templateRegex(templateBase: string): RegExp {
  const ext = extname(templateBase);
  const stem = templateBase.slice(0, templateBase.length - ext.length);
  const toPattern = (s: string) =>
    s
      .split(TOKEN_RE)
      .map((part, i) =>
        i % 2 === 1
          ? part === "{date}"
            ? "\\d{4}-\\d{2}-\\d{2}"
            : "\\d+"
          : part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"),
      )
      .join("");
  return new RegExp(`^${toPattern(stem)}(?:\\.\\d+)?${toPattern(ext)}$`);
}

function isPositiveNumber(n: unknown): n is number {
  return typeof n === "number" && Number.isFinite(n) && n > 0;
}

/**
 * Check a file target's options once, when the logger is created, so a typo
 * can never turn into "delete everything".
 */
function validateFileTarget(target: FileOutputOptions) {
  if (typeof target.path !== "string" || target.path.trim() === "")
    throw new Error("mime-logger: file output needs a non-empty `path`");
  if (target.maxSize != null && !(parseSize(target.maxSize) > 0))
    throw new Error("mime-logger: `maxSize` must be greater than 0");
  if (target.maxFiles != null && !(Number.isInteger(target.maxFiles) && target.maxFiles >= 1))
    throw new Error("mime-logger: `maxFiles` must be an integer ≥ 1");
  if (target.maxAge != null && !isPositiveNumber(target.maxAge))
    throw new Error("mime-logger: `maxAge` must be a number of days > 0");
  if (target.maxFiles != null || target.maxAge != null) {
    const name = basename(target.path);
    // The extension and a fixed part of the name are what keep pruning away from unrelated files.
    if (TOKEN_RE.test(extname(name)) || extname(name).length < 2)
      throw new Error(
        "mime-logger: `maxFiles`/`maxAge` need a file name with a fixed extension, like `{date}.log`",
      );
  }
}

/**
 * Delete old files of a file target. Safety rules:
 * - only the folder of the current file, never sub-folders, never a filesystem root;
 * - only names produced by the `path` template (same extension, `.N` rotation index allowed);
 * - only regular files: directories and symlinks are never touched;
 * - never a file that a logger has open, the current one included.
 * A template with tokens in its folder part is therefore pruned per folder.
 */
function pruneFiles(target: FileOutputOptions, currentPath: string) {
  if (target.maxFiles == null && target.maxAge == null) return;
  const dir = resolve(dirname(currentPath));
  if (parse(dir).root === dir) return;

  const regex = templateRegex(basename(target.path));
  const protectedPaths = new Set([resolve(currentPath)]);
  for (const sink of sinks.values()) protectedPaths.add(resolve(sink.path));

  const files: { path: string; mtime: number }[] = [];
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    if (!regex.test(name)) continue;
    const path = join(dir, name);
    if (protectedPaths.has(path)) continue;
    try {
      const st = lstatSync(path);
      if (st.isFile()) files.push({ path, mtime: st.mtimeMs });
    } catch {
      // gone in the meantime
    }
  }
  files.sort((a, b) => b.mtime - a.mtime);

  const toDelete = new Set<string>();
  if (isPositiveNumber(target.maxAge)) {
    const limit = Date.now() - target.maxAge * 24 * 60 * 60 * 1000;
    for (const f of files) if (f.mtime < limit) toDelete.add(f.path);
  }
  if (Number.isInteger(target.maxFiles) && (target.maxFiles as number) >= 1) {
    // The current file counts as one.
    for (const f of files.slice((target.maxFiles as number) - 1)) toDelete.add(f.path);
  }
  for (const p of toDelete) {
    try {
      unlinkSync(p);
    } catch {
      // in use or already gone
    }
  }
}

function openFile(path: string, maxSize: number) {
  const fd = openSync(path, "a");
  const size = maxSize ? fstatSync(fd).size : 0;
  return { fd, size };
}

function openSink(base: string, target: FileOutputOptions): FileSink {
  const dir = dirname(base);
  if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
  const maxSize = parseSize(target.maxSize);
  let index = 0;
  if (maxSize) {
    // Continue in the first file that still has room.
    while (
      existsSync(withIndex(base, index)) &&
      statSync(withIndex(base, index)).size >= maxSize
    )
      index++;
  }
  const path = withIndex(base, index);
  const { fd, size } = openFile(path, maxSize);
  if (!exitHookInstalled) {
    exitHookInstalled = true;
    process.once("exit", closeAll);
  }
  pruneFiles(target, path);
  return {
    fd,
    base,
    path,
    index,
    size,
    label: target.path,
    pending: [],
    pendingBytes: 0,
    flushScheduled: false,
  };
}

function createFileWriter(target: FileOutputOptions) {
  validateFileTarget(target);
  const maxSize = parseSize(target.maxSize);
  let currentKey: string | undefined;

  const write = (message: string) => {
    try {
      writeLine(message);
    } catch (err) {
      // Opening or rotating failed: drop the file, retry on the next log.
      if (currentKey !== undefined) closeSink(currentKey);
      currentKey = undefined;
      reportWriteError(target.path, err);
    }
  };

  const writeLine = (message: string) => {
    const base = resolveFilePath(target.path);
    if (currentKey !== undefined && currentKey !== base) closeSink(currentKey);
    currentKey = base;

    let sink = sinks.get(base);
    if (!sink) {
      sink = openSink(base, target);
      sinks.set(base, sink);
    }

    const line = ansis.strip(message) + "\n";
    const bytes = Buffer.byteLength(line);
    if (maxSize && sink.size > 0 && sink.size + bytes > maxSize) {
      flushSink(sink);
      closeSync(sink.fd);
      sink.index++;
      sink.path = withIndex(base, sink.index);
      const opened = openFile(sink.path, maxSize);
      sink.fd = opened.fd;
      sink.size = opened.size;
      pruneFiles(target, sink.path);
    }
    sink.pending.push(line);
    sink.pendingBytes += bytes;
    sink.size += bytes;
    if (target.sync || sink.pendingBytes >= MAX_PENDING_BYTES) flushSink(sink);
    else scheduleFlush(sink);
  };

  const close = () => {
    if (currentKey !== undefined) closeSink(currentKey);
    currentKey = undefined;
  };

  return { write, close };
}

// ─── console ─────────────────────────────────────────────────────────────────

let stderrColors: boolean | undefined;
function stderrSupportsColor(): boolean {
  if (stderrColors === undefined)
    stderrColors = new Ansis({ stream: process.stderr }).level > 0;
  return stderrColors;
}

function isStderrLevel(level: LogLevel) {
  return level === LogLevel.WARN || level === LogLevel.ERROR;
}

// ─── build ───────────────────────────────────────────────────────────────────

interface Target {
  console: boolean;
  write: (message: string, obj: FormatObject, raw: boolean) => void;
  close?: () => void;
}

function withStack(
  message: string,
  obj: FormatObject,
  format: OutputOptions["format"],
  showStack?: boolean,
): string {
  if (!showStack || format === Formats.json) return message;
  const errors = obj.args.filter((a): a is Error => a instanceof Error);
  if (errors.length === 0) return message;
  return message + "\n" + errors.map(formatError).join("\n");
}

export function buildOutput(
  targets: OutputTarget | OutputTarget[],
  opts: OutputOptions = {},
): Output {
  const list = Array.isArray(targets) ? targets : [targets];

  const consoleStream = (level: LogLevel): NodeJS.WriteStream =>
    opts.stderr && isStderrLevel(level) ? process.stderr : process.stdout;

  const built: Target[] = list.map((target) => {
    if (target === "console") {
      return {
        console: true,
        write: (message, obj, raw) => {
          let msg = withStack(message, obj, opts.format, opts.showStack);
          const toStderr = opts.stderr && isStderrLevel(obj.level);
          if (toStderr && !stderrSupportsColor()) msg = ansis.strip(msg);
          if (raw) consoleStream(obj.level).write(msg);
          else if (toStderr) console.error(msg);
          else console.log(msg);
        },
      };
    }
    if (typeof target === "function") {
      return {
        console: false,
        write: (message, obj) =>
          target(withStack(message, obj, opts.format, opts.showStack), obj),
      };
    }
    const file = createFileWriter(target);
    return {
      console: false,
      write: (message, obj) => {
        const format = target.format ?? opts.format;
        const msg = target.format ? formatMessage(obj, target.format) : message;
        file.write(withStack(msg, obj, format, opts.showStack));
      },
      close: file.close,
    };
  });

  return {
    write: (message, obj) => {
      for (const t of built) t.write(message, obj, false);
    },
    writeRaw: (message, obj) => {
      for (const t of built) t.write(message, obj, true);
    },
    close: () => {
      for (const t of built) t.close?.();
    },
  };
}
