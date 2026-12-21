/// <reference types="node" />
import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import { MimeLogger, Formats } from "../src/index.js";

vi.mock("fs", () => ({
  existsSync: vi.fn().mockReturnValue(false),
  mkdirSync: vi.fn(),
  openSync: vi.fn(() => 42),
  writeSync: vi.fn(),
  closeSync: vi.fn(),
  fstatSync: vi.fn(() => ({ size: 0 })),
}));

import { openSync, writeSync, mkdirSync } from "fs";

import { _clearCaches } from "../src/output.js";

describe("output: console (default)", () => {
  let logs: string[] = [];
  let spy: any;

  beforeEach(() => {
    logs = [];
    spy = vi.spyOn(console, "log").mockImplementation((msg) => logs.push(msg));
  });
  afterEach(() => spy.mockRestore());

  test("logs go to console.log by default", () => {
    new MimeLogger().info("hello");
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("hello");
  });

  test("explicit console target same as default", () => {
    new MimeLogger(undefined, { output: "console" }).info("hello");
    expect(logs).toHaveLength(1);
  });
});

describe("output: custom fn", () => {
  test("custom fn receives formatted message", () => {
    const received: string[] = [];
    new MimeLogger(undefined, {
      format: Formats.json,
      output: (msg) => received.push(msg),
    }).info("hello");

    expect(received).toHaveLength(1);
    expect(JSON.parse(received[0]).message).toBe("hello");
  });

  test("custom fn receives FormatObject as 2nd arg", () => {
    let capturedObj: any;
    new MimeLogger("svc", {
      output: (_msg, obj) => {
        capturedObj = obj;
      },
    }).warn("test");

    expect(capturedObj.level).toBe("warn");
    expect(capturedObj.name).toBe("svc");
    expect(capturedObj.message).toBe("test");
  });

  test("multiple calls all reach fn", () => {
    const received: string[] = [];
    const logger = new MimeLogger(undefined, {
      format: (obj) => obj.message,
      output: (msg) => received.push(msg),
    });
    logger.info("a");
    logger.warn("b");
    logger.error("c");
    expect(received).toEqual(["a", "b", "c"]);
  });
});

describe("output: fan-out array", () => {
  let logs: string[] = [];
  let spy: any;

  beforeEach(() => {
    logs = [];
    spy = vi.spyOn(console, "log").mockImplementation((msg) => logs.push(msg));
  });
  afterEach(() => spy.mockRestore());

  test("message reaches all targets", () => {
    const custom: string[] = [];
    new MimeLogger(undefined, {
      format: (obj) => obj.message,
      output: ["console", (msg) => custom.push(msg)],
    }).info("hello");

    expect(logs[0]).toBe("hello");
    expect(custom[0]).toBe("hello");
  });

  test("three targets all called", () => {
    const a: string[] = [],
      b: string[] = [];
    new MimeLogger(undefined, {
      format: (obj) => obj.message,
      output: [(msg) => a.push(msg), (msg) => b.push(msg), "console"],
    }).info("msg");

    expect(a).toHaveLength(1);
    expect(b).toHaveLength(1);
    expect(logs).toHaveLength(1);
  });
});

describe("output: file", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    _clearCaches();
  });

  test("file opened with append flag", () => {
    new MimeLogger(undefined, {
      output: { type: "file", path: "logs/test.log" },
    }).info("msg");

    expect(openSync).toHaveBeenCalledWith("logs/test.log", "a");
  });

  test("write called with message + newline", () => {
    new MimeLogger(undefined, {
      format: (obj) => obj.message,
      output: { type: "file", path: "logs/test.log" },
    }).info("written");
    _clearCaches(); // flush pending lines

    expect(writeSync).toHaveBeenCalledWith(42, "written\n");
  });

  test("file reused across writes (openSync called once)", () => {
    const logger = new MimeLogger(undefined, {
      format: (obj) => obj.message,
      output: { type: "file", path: "logs/reuse.log" },
    });
    logger.info("a");
    logger.info("b");
    logger.info("c");
    _clearCaches();

    expect(openSync).toHaveBeenCalledTimes(1);
    // Lines of the same tick are written in one call.
    expect(writeSync).toHaveBeenCalledTimes(1);
    expect(writeSync).toHaveBeenCalledWith(42, "a\nb\nc\n");
  });

  test("nothing written before the end of the tick", async () => {
    new MimeLogger(undefined, {
      output: { type: "file", path: "logs/tick.log" },
    }).info("msg");
    expect(writeSync).not.toHaveBeenCalled();
    await new Promise((r) => setImmediate(r));
    expect(writeSync).toHaveBeenCalledTimes(1);
  });

  test("sync: true writes each line right away", () => {
    const logger = new MimeLogger(undefined, {
      format: (obj) => obj.message,
      output: { type: "file", path: "logs/sync.log", sync: true },
    });
    logger.info("a");
    expect(writeSync).toHaveBeenCalledWith(42, "a\n");
    logger.info("b");
    expect(writeSync).toHaveBeenCalledTimes(2);
  });

  test("64 KB pending are written without waiting for the tick", () => {
    const logger = new MimeLogger(undefined, {
      format: (obj) => obj.message,
      output: { type: "file", path: "logs/big.log" },
    });
    const chunk = "x".repeat(1023); // 1 KB with the newline
    for (let i = 0; i < 64; i++) logger.info(chunk);
    expect(writeSync).toHaveBeenCalledTimes(1);
  });

  test("ANSI codes stripped before writing", () => {
    new MimeLogger(undefined, {
      format: (_obj, c) => c.red("error") + " plain",
      output: { type: "file", path: "logs/ansi.log" },
    }).info("msg");
    _clearCaches();

    const written: string = (writeSync as any).mock.calls[0][1];
    expect(written).not.toMatch(/\x1b\[/);
    expect(written).toContain("error plain");
  });

  test("mkdirSync called for directory", () => {
    new MimeLogger(undefined, {
      output: { type: "file", path: "logs/sub/test.log" },
    }).info("msg");

    expect(mkdirSync).toHaveBeenCalledWith("logs/sub", { recursive: true });
  });

  test("mkdirSync not called again for same dir", () => {
    const logger = new MimeLogger(undefined, {
      output: { type: "file", path: "logs/cached/app.log" },
    });
    logger.info("a");
    logger.info("b");

    expect(mkdirSync).toHaveBeenCalledTimes(1);
  });

  test("{date} token resolved in path", () => {
    new MimeLogger(undefined, {
      output: { type: "file", path: "logs/{date}.log" },
    }).info("msg");

    const path: string = (openSync as any).mock.calls[0][0];
    expect(path).toMatch(/logs\/\d{4}-\d{2}-\d{2}\.log/);
  });

  test("{hour} token resolved to 2-digit hour", () => {
    new MimeLogger(undefined, {
      output: { type: "file", path: "logs/{hour}.log" },
    }).info("msg");

    const path: string = (openSync as any).mock.calls[0][0];
    expect(path).toMatch(/logs\/\d{2}\.log/);
  });

  test("{year}-{month}-{day} tokens all resolved", () => {
    new MimeLogger(undefined, {
      output: { type: "file", path: "logs/{year}/{month}/{day}.log" },
    }).info("msg");

    const path: string = (openSync as any).mock.calls[0][0];
    expect(path).toMatch(/logs\/\d{4}\/\d{2}\/\d{2}\.log/);
  });

  test("{date} consistent with {year}-{month}-{day}", () => {
    new MimeLogger(undefined, {
      output: { type: "file", path: "a/{date}.log" },
    }).info("msg");
    new MimeLogger(undefined, {
      output: { type: "file", path: "b/{year}-{month}-{day}.log" },
    }).info("msg");

    const paths = (openSync as any).mock.calls.map(
      (c: any[]) => c[0] as string,
    );
    const datePart = paths[0].replace("a/", "").replace(".log", "");
    const ymdPart = paths[1].replace("b/", "").replace(".log", "");
    expect(datePart).toBe(ymdPart);
  });

  test("static path (no tokens) used as-is", () => {
    new MimeLogger(undefined, {
      output: { type: "file", path: "logs/app.log" },
    }).info("msg");

    expect(openSync).toHaveBeenCalledWith("logs/app.log", "a");
  });
});

describe("output: child inheritance", () => {
  test("child uses parent output target", () => {
    const received: string[] = [];
    const parent = new MimeLogger("parent", {
      format: (obj) => obj.name ?? "",
      output: (msg) => received.push(msg),
    });
    parent.child("child").info("msg");
    expect(received[0]).toBe("parent/child");
  });
});
