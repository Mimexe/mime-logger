export enum LogLevel {
  INFO = "info",
  WARN = "warn",
  ERROR = "error",
}

export type LogContext = Record<string, unknown>;

export interface FormatObject {
  message: string;
  name?: string;
  timestamp: Date;
  level: LogLevel;
  args: any[];
  /** Context fields set on the logger or its parents (see `child(name, context)`). */
  context?: LogContext;
}

export interface ColorHelpers {
  red: (s: string) => string;
  yellow: (s: string) => string;
  blue: (s: string) => string;
  green: (s: string) => string;
  cyan: (s: string) => string;
  magenta: (s: string) => string;
  gray: (s: string) => string;
  bold: (s: string) => string;
  dim: (s: string) => string;
}

export type FormatFn = (obj: FormatObject, colors: ColorHelpers) => string;

export interface FileOutputOptions {
  type: "file";
  /** Path to log file. Supports time tokens: `{year}` `{month}` `{day}` `{date}` `{hour}` `{minutes}` `{seconds}` `{ms}` */
  path: string;
  /** Format for this file only, overrides the logger's `format` (e.g. `Formats.json`). */
  format?: string | FormatFn;
  /** Start a new file (`app.1.log`, `app.2.log`…) once the current one reaches this size. Bytes, or a string like `"10MB"`. */
  maxSize?: number | string;
  /** Keep at most this many log files matching `path`; the oldest are deleted. */
  maxFiles?: number;
  /** Delete log files matching `path` older than this many days. */
  maxAge?: number;
  /**
   * Write each line to disk right away. Default `false`: lines are buffered
   * and written in one go at the end of the current tick (or once 64 KB are
   * pending), and on `close()` / process exit. Use `true` if the process may
   * be killed hard (SIGKILL, Ctrl+C without handler) and no line may be lost.
   */
  sync?: boolean;
}

export type OutputTarget =
  | "console"
  | FileOutputOptions
  | ((message: string, obj: FormatObject) => void);

export interface LoggerOptions {
  format?: string | FormatFn;
  output?: OutputTarget | OutputTarget[];
  /** Send `warn` and `error` console output to stderr instead of stdout. Default `false`. */
  stderr?: boolean;
  /** Print the stack of `Error` arguments under the message. Default `false`. */
  showStack?: boolean;
  /** Context fields added to every log of this logger and its children. */
  context?: LogContext;
}
