/// <reference types="node" />
import { describe, test, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from "fs";
import { tmpdir } from "os";
import { execFileSync } from "child_process";
import { join } from "path";
import { MimeLogger, LogLevel, Formats, closeAll } from "../src/index.js";
import { parseSize } from "../src/output.js";
import { formatDuration } from "../src/logger.js";

function captureConsole() {
  const out: string[] = [];
  const err: string[] = [];
  const spies = [
    vi.spyOn(console, "log").mockImplementation((m) => out.push(m)),
    vi.spyOn(console, "error").mockImplementation((m) => err.push(m)),
  ];
  return { out, err, restore: () => spies.forEach((s) => s.mockRestore()) };
}

describe("stderr option", () => {
  let c: ReturnType<typeof captureConsole>;
  beforeEach(() => (c = captureConsole()));
  afterEach(() => c.restore());

  test("off by default: everything on stdout", () => {
    const l = new MimeLogger();
    l.warn("w");
    l.error("e");
    expect(c.out).toHaveLength(2);
    expect(c.err).toHaveLength(0);
  });

  test("warn/error go to stderr, info stays on stdout", () => {
    const l = new MimeLogger(undefined, { stderr: true });
    l.info("i");
    l.warn("w");
    l.error("e");
    expect(c.out).toHaveLength(1);
    expect(c.err).toHaveLength(2);
    expect(c.err[1]).toContain("e");
  });
});

describe("context", () => {
  test("child context shown as key=value", () => {
    const c = captureConsole();
    new MimeLogger("app").child("api", { requestId: 42, user: "bob" }).info("hi");
    c.restore();
    expect(c.out[0]).toContain("requestId=42");
    expect(c.out[0]).toContain("user=bob");
  });

  test("nested children merge context", () => {
    let obj: any;
    new MimeLogger("a", { context: { a: 1 }, output: (_m, o) => (obj = o) })
      .child("b", { b: 2 })
      .child("c", { a: 3 })
      .info("x");
    expect(obj.context).toEqual({ a: 3, b: 2 });
    expect(obj.name).toBe("a/b/c");
  });

  test("no context → no suffix and no context field", () => {
    let obj: any;
    new MimeLogger(undefined, { format: (o) => o.message, output: (_m, o) => (obj = o) }).info("x");
    expect(obj.context).toBeUndefined();
  });

  test("{ctx} template token and json field", () => {
    const got: string[] = [];
    new MimeLogger(undefined, {
      format: "{message} [{ctx}]",
      context: { id: 7 },
      output: (m) => got.push(m),
    }).info("m");
    expect(got[0]).toBe("m [id=7]");

    const json: string[] = [];
    new MimeLogger(undefined, { format: Formats.json, context: { id: 7 }, output: (m) => json.push(m) }).info("m");
    expect(JSON.parse(json[0]).context).toEqual({ id: 7 });
  });

  test("string values with spaces are quoted", () => {
    const got: string[] = [];
    new MimeLogger(undefined, { format: "{ctx}", context: { msg: "a b" }, output: (m) => got.push(m) }).info("x");
    expect(got[0]).toBe('msg="a b"');
  });
});

describe("showStack", () => {
  test("off by default", () => {
    const got: string[] = [];
    new MimeLogger(undefined, { output: (m) => got.push(m) }).error("failed", new Error("boom"));
    expect(got[0]).not.toContain("boom");
  });

  test("appends error and stack frames", () => {
    const got: string[] = [];
    new MimeLogger(undefined, { showStack: true, output: (m) => got.push(m) }).error("failed", new Error("boom"));
    expect(got[0]).toContain("Error: boom");
    expect(got[0]).toMatch(/\n\s+at /);
    expect(got[0]).not.toContain("node:internal");
  });

  test("includes cause", () => {
    const got: string[] = [];
    const err = new Error("outer", { cause: new Error("inner") });
    new MimeLogger(undefined, { showStack: true, output: (m) => got.push(m) }).error("x", err);
    expect(got[0]).toContain("Caused by:");
    expect(got[0]).toContain("inner");
  });

  test("json format gets errors field instead of text", () => {
    const got: string[] = [];
    new MimeLogger(undefined, { showStack: true, format: Formats.json, output: (m) => got.push(m) }).error(
      "x",
      new Error("boom"),
    );
    const parsed = JSON.parse(got[0]);
    expect(parsed.errors[0].message).toBe("boom");
  });
});

describe("time / timeEnd", () => {
  test("logs label and duration", () => {
    const got: string[] = [];
    const l = new MimeLogger(undefined, { format: "{message}", output: (m) => got.push(m) });
    l.time("load");
    const ms = l.timeEnd("load");
    expect(typeof ms).toBe("number");
    expect(got[0]).toMatch(/^load: \d+ms$/);
  });

  test("unknown timer warns", () => {
    const got: any[] = [];
    const l = new MimeLogger(undefined, { output: (_m, o) => got.push(o) });
    expect(l.timeEnd("nope")).toBeUndefined();
    expect(got[0].level).toBe(LogLevel.WARN);
  });

  test("formatDuration", () => {
    expect(formatDuration(12.4)).toBe("12ms");
    expect(formatDuration(1234)).toBe("1.23s");
    expect(formatDuration(125_000)).toBe("2m 5s");
  });
});

describe("write() follows output", () => {
  test("write() reaches custom targets", () => {
    const got: string[] = [];
    new MimeLogger(undefined, { format: "{message}", output: (m) => got.push(m) }).write("hey");
    expect(got).toEqual(["hey"]);
  });
});

describe("file output (real fs)", () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "mime-logger-"));
  });
  afterEach(() => {
    closeAll();
    rmSync(dir, { recursive: true, force: true });
  });

  test("per-target format writes JSON lines", () => {
    const path = join(dir, "app.log");
    const l = new MimeLogger("svc", { output: { type: "file", path, format: Formats.json } });
    l.info("one");
    l.warn("two");
    l.close();
    const lines = readFileSync(path, "utf8").trim().split("\n").map((x) => JSON.parse(x));
    expect(lines.map((x) => x.message)).toEqual(["one", "two"]);
  });

  test("maxSize rotates to app.1.log, app.2.log", () => {
    const path = join(dir, "app.log");
    const l = new MimeLogger(undefined, {
      format: "{message}",
      output: { type: "file", path, maxSize: 25 },
    });
    for (let i = 0; i < 6; i++) l.info("0123456789"); // 11 bytes per line, 2 per file
    l.close();
    expect(readdirSync(dir).sort()).toEqual(["app.1.log", "app.2.log", "app.log"]);
    expect(readFileSync(join(dir, "app.2.log"), "utf8")).toBe("0123456789\n0123456789\n");
  });

  test("maxSize resumes in the first file with room", () => {
    const path = join(dir, "app.log");
    writeFileSync(path, "x".repeat(30));
    const l = new MimeLogger(undefined, { format: "{message}", output: { type: "file", path, maxSize: 20 } });
    l.info("hi");
    l.close();
    expect(readFileSync(join(dir, "app.1.log"), "utf8")).toBe("hi\n");
  });

  test("maxFiles keeps the most recent files", () => {
    const old = Date.now() / 1000 - 1000;
    ["2020-01-01", "2020-01-02", "2020-01-03"].forEach((d, i) => {
      const p = join(dir, `${d}.log`);
      writeFileSync(p, "old");
      utimesSync(p, old + i, old + i);
    });
    writeFileSync(join(dir, "other.txt"), "keep");
    const l = new MimeLogger(undefined, { output: { type: "file", path: join(dir, "{date}.log"), maxFiles: 2 } });
    l.info("now");
    l.close();
    const files = readdirSync(dir).sort();
    expect(files).toContain("2020-01-03.log");
    expect(files).toContain("other.txt");
    expect(files).not.toContain("2020-01-01.log");
    expect(files).not.toContain("2020-01-02.log");
    expect(files).toHaveLength(3);
  });

  test("maxAge deletes old files", () => {
    const p = join(dir, "2020-01-01.log");
    writeFileSync(p, "old");
    const tenDaysAgo = Date.now() / 1000 - 10 * 86400;
    utimesSync(p, tenDaysAgo, tenDaysAgo);
    const l = new MimeLogger(undefined, { output: { type: "file", path: join(dir, "{date}.log"), maxAge: 7 } });
    l.info("now");
    l.close();
    expect(readdirSync(dir)).not.toContain("2020-01-01.log");
  });

  test("pruning never touches folders, other extensions or open files", () => {
    const old = Date.now() / 1000 - 30 * 86400;
    const touch = (name: string) => {
      const p = join(dir, name);
      writeFileSync(p, "x");
      utimesSync(p, old, old);
    };
    mkdirSync(join(dir, "2020-01-01.log")); // a folder whose name matches
    touch("2020-01-02.txt"); // other extension
    touch("notes.log"); // same extension, not from the template
    // Another logger keeps an old matching file open.
    const keep = join(dir, "2020-01-03.log");
    const other = new MimeLogger(undefined, { output: { type: "file", path: keep } });
    other.info("open");
    utimesSync(keep, old, old);

    const l = new MimeLogger(undefined, {
      output: { type: "file", path: join(dir, "{date}.log"), maxFiles: 1, maxAge: 1 },
    });
    l.info("now");
    const files = readdirSync(dir);
    expect(files).toContain("2020-01-01.log");
    expect(files).toContain("2020-01-02.txt");
    expect(files).toContain("notes.log");
    expect(files).toContain("2020-01-03.log");
  });

  test("invalid retention options throw when the logger is created", () => {
    const make = (o: object) => () =>
      new MimeLogger(undefined, { output: { type: "file", path: join(dir, "{date}.log"), ...o } });
    expect(make({ maxFiles: 0 })).toThrow();
    expect(make({ maxFiles: 1.5 })).toThrow();
    expect(make({ maxAge: -1 })).toThrow();
    expect(make({ maxAge: NaN })).toThrow();
    expect(make({ maxSize: 0 })).toThrow();
    expect(make({ maxSize: "0MB" })).toThrow();
    expect(() => new MimeLogger(undefined, { output: { type: "file", path: "" } })).toThrow();
    expect(() => new MimeLogger(undefined, { output: { type: "file", path: join(dir, "app"), maxFiles: 3 } })).toThrow();
    expect(() => new MimeLogger(undefined, { output: { type: "file", path: join(dir, "app.{date}"), maxFiles: 3 } })).toThrow();
  });

  test("a write error warns once and does not throw", async () => {
    const spy = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    mkdirSync(join(dir, "taken.log")); // a folder where the file should be
    const l = new MimeLogger(undefined, { output: { type: "file", path: join(dir, "taken.log") } });
    expect(() => {
      l.info("a");
      l.info("b");
    }).not.toThrow();
    await new Promise((r) => setImmediate(r));
    l.info("c");
    await new Promise((r) => setImmediate(r));
    const warnings = spy.mock.calls.filter((c) => String(c[0]).includes("cannot write"));
    spy.mockRestore();
    expect(warnings).toHaveLength(1);
  });

  test("pending lines are written on close() and keep their order", () => {
    const path = join(dir, "order.log");
    const l = new MimeLogger(undefined, { format: "{message}", output: { type: "file", path } });
    for (let i = 0; i < 1000; i++) l.info(String(i));
    l.close();
    const lines = readFileSync(path, "utf8").trim().split("\n");
    expect(lines).toHaveLength(1000);
    expect(lines[999]).toBe("999");
  });

  test("pending lines survive process.exit()", () => {
    const path = join(dir, "exit.log").replace(/\\/g, "/");
    const lib = join(__dirname, "../dist/index.mjs").replace(/\\/g, "/");
    const script = `import { MimeLogger } from "file:///${lib.replace(/^\//, "")}";
      const l = new MimeLogger(undefined, { format: "{message}", output: { type: "file", path: ${JSON.stringify(path)} } });
      for (let i = 0; i < 100; i++) l.info("line " + i);
      process.exit(0);`;
    execFileSync(process.execPath, ["--input-type=module", "-e", script]);
    const lines = readFileSync(path, "utf8").trim().split("\n");
    expect(lines).toHaveLength(100);
  });

  test("parseSize", () => {
    expect(parseSize("10MB")).toBe(10 * 1024 * 1024);
    expect(parseSize("1.5k")).toBe(1536);
    expect(parseSize(100)).toBe(100);
    expect(() => parseSize("lots")).toThrow();
  });
});
