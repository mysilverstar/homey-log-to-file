const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { buffer } = require("node:stream/consumers");
const { pipeline } = require("node:stream/promises");
const { createGunzip } = require("node:zlib");
const tar = require("tar-stream");
const compress = require("../log-archive");

async function withLogs(run) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "logger-"));
  try {
    await run(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

async function unpack(archive) {
  assert.equal(archive.type, "application/gzip");
  const files = {};
  const extract = tar.extract();
  extract.on("entry", (header, stream, next) => {
    buffer(stream).then(data => {
      files[header.name] = data;
      next();
    }, next);
  });
  await pipeline([Buffer.from(await archive.arrayBuffer())], createGunzip(), extract);
  return files;
}

// FileHandle instrumentation is scoped to this fixture and restored after each test.
async function interceptOpen(dir, intercept, run) {
  const original = fs.open;
  fs.open = async (file, ...args) => {
    if (path.dirname(file) === dir) return intercept(file, () => original(file, ...args));
    return original(file, ...args);
  };
  try {
    return await run();
  } finally {
    fs.open = original;
  }
}

test("matches only the selected filename and its numbered rotations", () => withLogs(async dir => {
  const name = "a+[x].log";
  await fs.writeFile(path.join(dir, "aax.log"), "unrelated");
  await fs.writeFile(path.join(dir, "a+[x].log.bak"), "unrelated");
  await fs.mkdir(path.join(dir, "a+[x]3.log"));
  await fs.symlink("aax.log", path.join(dir, "a+[x]4.log"));
  assert.equal(await compress(dir, name), null);
  await fs.writeFile(path.join(dir, name), "current");
  await fs.writeFile(path.join(dir, "a+[x]10.log"), "");
  assert.deepEqual(await unpack(await compress(dir, name)), {
    [name]: Buffer.from("current"),
    "a+[x]10.log": Buffer.alloc(0),
  });
}));

test("reuses read buffers without overwriting entries still being compressed", () => withLogs(async dir => {
  const files = {};
  for (let i = 0; i < 10; i++) {
    const name = "app" + (i || "") + ".log";
    files[name] = Buffer.alloc(i === 9 ? 2 * 1024 * 1024 + 17 : 512 * 1024, i);
    await fs.writeFile(path.join(dir, name), files[name]);
  }
  const buffers = new Set();
  const archive = await interceptOpen(dir, async (file, open) => {
    const handle = await open();
    const read = handle.read.bind(handle);
    handle.read = (buf, offset, length, pos) => {
      assert.ok(buf.length <= 512 * 1024);
      buffers.add(buf);
      return read(buf, offset, Math.min(length, 16384), pos);
    };
    return handle;
  }, () => compress(dir, "app.log"));
  assert.ok(buffers.size > 0 && buffers.size < Object.keys(files).length);
  assert.deepEqual(await unpack(archive), files);
}));

test("skips a rotated file and stores only the bytes read after truncation", () => withLogs(async dir => {
  for (const name of ["app.log", "app1.log", "app2.log"]) {
    await fs.writeFile(path.join(dir, name), "first line\nsecond line\n");
  }
  const archive = await interceptOpen(dir, async (file, open) => {
    if (file.endsWith("app1.log")) await fs.unlink(file);
    const handle = await open();
    const stat = handle.stat.bind(handle);
    handle.stat = async () => {
      const snapshot = await stat();
      if (file.endsWith("app.log")) await fs.truncate(file, 11);
      if (file.endsWith("app2.log")) await fs.appendFile(file, "extra\n");
      return snapshot;
    };
    return handle;
  }, () => compress(dir, "app.log"));
  assert.deepEqual(await unpack(archive), {
    "app.log": Buffer.from("first line\n"),
    "app2.log": Buffer.from("first line\nsecond line\n"),
  });
}));

test("keeps simultaneous archives independent at and above the buffer limit", () => withLogs(async dir => {
  const files = {
    "a.log": Buffer.alloc(512 * 1024, 11),
    "b.log": Buffer.alloc(2 * 1024 * 1024 + 1, 22),
  };
  const names = Object.keys(files);
  for (const name of names) await fs.writeFile(path.join(dir, name), files[name]);
  const archives = await Promise.all(names.map(name => compress(dir, name)));
  for (const [i, name] of names.entries()) {
    assert.deepEqual(await unpack(archives[i]), { [name]: files[name] });
  }
  assert.deepEqual((await fs.readdir(dir)).sort(), names);
}));

test("propagates a read failure, closes the file and allows a new attempt", () => withLogs(async dir => {
  const file = path.join(dir, "app.log");
  await fs.writeFile(file, "keep");
  let handle;
  const failure = new Error("read failed");
  await assert.rejects(interceptOpen(dir, async (file, open) => {
    handle = await open();
    handle.read = async () => { throw failure; };
    return handle;
  }, () => compress(dir, "app.log")), failure);
  assert.equal(handle.fd, -1);
  assert.deepEqual(await unpack(await compress(dir, "app.log")), { "app.log": Buffer.from("keep") });
}));

test("rejects an incomplete streamed entry without uploading a corrupt tar", () => withLogs(async dir => {
  const file = path.join(dir, "app.log");
  await fs.writeFile(file, Buffer.alloc(2 * 1024 * 1024, 1));
  await assert.rejects(interceptOpen(dir, async (file, open) => {
    const handle = await open();
    const read = handle.read.bind(handle);
    handle.read = async (...args) => {
      const result = await read(...args);
      await fs.truncate(file, 0);
      return result;
    };
    return handle;
  }, () => compress(dir, "app.log")), /truncated/);
  assert.deepEqual(await unpack(await compress(dir, "app.log")), { "app.log": Buffer.alloc(0) });
}));

test("gzip failure during small entries rejects the archive and permits retry", () => withLogs(async dir => {
  for (let i = 0; i < 4; i++) {
    await fs.writeFile(path.join(dir, "app" + i + ".log"), Buffer.alloc(256 * 1024, i));
  }
  const { Gzip } = require("node:zlib");
  const transform = Gzip.prototype._transform;
  const failure = new Error("gzip failed");
  // Keep the first payload pending while tar queues the next entry.
  Gzip.prototype._transform = function (chunk, encoding, done) {
    if (chunk.length > 512) return setTimeout(() => done(failure), 25);
    transform.call(this, chunk, encoding, done);
  };
  try {
    await assert.rejects(compress(dir, "app.log"), failure);
  } finally {
    delete Gzip.prototype._transform;
  }
  const files = await unpack(await compress(dir, "app.log"));
  assert.equal(Object.keys(files).length, 4);
}));
