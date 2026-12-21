import { yellow, cyan } from "ansis";
import {
  LogLevel,
  type FormatObject,
  type LogContext,
  type LoggerOptions,
} from "./types.js";
import { formatMessage, getLevelString } from "./formatter.js";
import { buildOutput, type Output } from "./output.js";

export function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(2)}s`;
  const min = Math.floor(ms / 60_000);
  const sec = Math.round((ms % 60_000) / 1000);
  return `${min}m ${sec}s`;
}

export class MimeLogger {
  name?: string;
  options: LoggerOptions;
  private _out: Output;
  private _timers = new Map<string, number>();

  constructor(name?: string, opts?: LoggerOptions) {
    this.name = name;
    this.options = opts ?? {};
    this._out = buildOutput(this.options.output ?? "console", {
      format: this.options.format,
      stderr: this.options.stderr,
      showStack: this.options.showStack,
    });
  }

  private _obj(level: LogLevel, message: string, args: any[]): FormatObject {
    const obj: FormatObject = {
      message,
      level,
      name: this.name,
      timestamp: new Date(),
      args,
    };
    const ctx = this.options.context;
    if (ctx && Object.keys(ctx).length > 0) obj.context = ctx;
    return obj;
  }

  log(level: LogLevel = LogLevel.INFO, message: string, args: any[]): void {
    if (!message) return;
    const obj = this._obj(level, message, args);
    this._out.write(formatMessage(obj, this.options.format), obj);
  }

  info(message: string, ...args: any[]): void {
    this.log(LogLevel.INFO, message, args);
  }

  warn(message: string, ...args: any[]): void {
    this.log(LogLevel.WARN, message, args);
  }

  error(message: string, ...args: any[]): void {
    this.log(LogLevel.ERROR, message, args);
  }

  /** Create a child logger named `parent/name`, with extra context fields merged over the parent's. */
  child(name: string, context?: LogContext): MimeLogger {
    const childName = this.name == null ? name : `${this.name}/${name}`;
    const options: LoggerOptions = { ...this.options };
    if (context) options.context = { ...this.options.context, ...context };
    return new MimeLogger(childName, options);
  }

  /** Start a timer. */
  time(label = "default"): void {
    this._timers.set(label, performance.now());
  }

  /** Stop a timer and log `label: 123ms`. Returns the duration in ms. */
  timeEnd(
    label = "default",
    level: LogLevel = LogLevel.INFO,
  ): number | undefined {
    const start = this._timers.get(label);
    if (start === undefined) {
      this.warn(`Timer "${label}" does not exist`);
      return undefined;
    }
    this._timers.delete(label);
    const ms = performance.now() - start;
    this.log(level, `${label}: ${formatDuration(ms)}`, []);
    return ms;
  }

  /** Close the log files this logger has open. Files are also closed when the process exits. */
  close(): void {
    this._out.close();
  }

  /** Like `info`, without a trailing newline on the console. */
  write(message: string, ...args: any[]): void {
    const obj = this._obj(LogLevel.INFO, message, args);
    this._out.writeRaw(formatMessage(obj, this.options.format), obj);
  }

  /**
   * @deprecated Will be removed in the next major version.
   */
  async promisesWrite(
    message: string,
    level: LogLevel = LogLevel.INFO,
    ...promises: Promise<any>[]
  ): Promise<void> {
    if (message.indexOf("%p") === -1) {
      throw new Error("No %p in message");
    }

    const now = new Date();
    const levelString = getLevelString(level);
    const nameSection = this.name ? yellow(` (${this.name})`) : "";
    const start = `[${now.toLocaleTimeString()}.${now.getMilliseconds()}] ${levelString}${nameSection}: `;
    const parts = message.split("%p");

    process.stdout.write(start);
    let i = 0;
    for (const part of parts) {
      process.stdout.write(cyan(part));
      if (i < promises.length) {
        process.stdout.write(cyan(String(await promises[i])));
      }
      i++;
    }
    process.stdout.write("\n");
  }
}

export default MimeLogger;
