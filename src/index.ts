export { MimeLogger } from "./logger.js";
export { LogLevel } from "./types.js";
export type {
  FormatObject,
  LoggerOptions,
  FormatFn,
  ColorHelpers,
  OutputTarget,
  FileOutputOptions,
  LogContext,
} from "./types.js";
export { getLevelString, getCallerInfo, formatError } from "./formatter.js";
export { closeAll } from "./output.js";
export type { CallerInfoOptions } from "./formatter.js";
export { Formats, colors } from "./presets.js";

import MimeLogger from "./logger.js";
export default MimeLogger;
