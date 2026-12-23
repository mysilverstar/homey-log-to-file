const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { LogToFile } = require("..");

async function withLogger(filename, check) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "logger-upload-"));
  const { fetch } = global;
  const stdout = process.stdout.write;
  const stderr = process.stderr.write;
  try {
    await fs.writeFile(path.join(dir, "logs.tar.gz"), "previous");
    await fs.writeFile(path.join(dir, "demo1.log"), "keep");
    const logger = await LogToFile({
      logDirectory: dir, filename, postUrl: "https://example.invalid/addLogFILE",
      key: "test-key", homeyId: "test-homey", appId: "test-app",
    });
    await check(dir, logger);
  } finally {
    process.stdout.write = stdout;
    process.stderr.write = stderr;
    global.fetch = fetch;
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test("cleans the old upload archive and preserves the multipart contract and local logs", () =>
  withLogger("demo.log", async (dir, logger) => {
    await assert.rejects(fs.stat(path.join(dir, "logs.tar.gz")), { code: "ENOENT" });
    let calls = 0;
    global.fetch = async (url, options) => {
      assert.equal(url, "https://example.invalid/addLogFILE");
      assert.equal(options.method, "POST");
      assert.deepEqual(options.headers, {
        "x-service-key": "test-key", homeyId: "test-homey", appId: "test-app",
      });
      const file = options.body.get("logFile");
      assert.equal(file.name, "logs.tar.gz");
      assert.equal(file.type, "application/gzip");
      assert.ok(file.size > 0);
      if (++calls === 1) return { ok: false, status: 503, text: async () => "retry" };
      return { ok: true };
    };
    await assert.rejects(logger.sendLogs(), /HTTP 503 retry/);
    assert.equal((await logger.sendLogs()).status, "success");
    assert.equal(calls, 2);
    assert.equal(await fs.readFile(path.join(dir, "demo1.log"), "utf8"), "keep");
    await assert.rejects(fs.stat(path.join(dir, "logs.tar.gz")), { code: "ENOENT" });
  })
);

test("keeps logs.tar.gz if it is the configured log filename", () =>
  withLogger("logs.tar.gz", async dir => {
    assert.equal(await fs.readFile(path.join(dir, "logs.tar.gz"), "utf8"), "previous");
  })
);
