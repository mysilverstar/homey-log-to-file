const { constants } = require("node:fs");
const fs = require("node:fs/promises");
const path = require("node:path");
const { Writable } = require("node:stream");
const { blob } = require("node:stream/consumers");
const { pipeline } = require("node:stream/promises");
const { createGzip } = require("node:zlib");
const tar = require("tar-stream");

const MAX_BUFFER_SIZE = 512 * 1024;

function escapeRegex(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function openLog(file) {
  try {
    return await fs.open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    // 목록 조회 후 로테이션으로 사라진 파일과 심볼릭 링크는 건너뛴다.
    if (error.code === "ENOENT" || error.code === "ELOOP") return null;
    throw error;
  }
}

// tar에 넘긴 시점에는 gzip이 아직 파일 내용을 읽고 있을 수 있다.
// 실제로 gzip 쓰기가 끝난 버퍼만 이번 전송의 다음 파일에 재사용한다.
function createBufferPool(gzip) {
  const pending = new WeakMap();
  let spare;

  const sink = new Writable({
    write(chunk, encoding, done) {
      gzip.write(chunk, (error) => {
        const buffer = pending.get(chunk);
        if (!error && buffer) {
          pending.delete(chunk);
          if (!spare || spare.length < buffer.length) spare = buffer;
        }
        done(error);
      });
    },
    final(done) {
      gzip.end(done);
    },
  });

  async function read(handle, size, position = 0) {
    if (!size) return Buffer.alloc(0);
    const buffer = spare && spare.length >= size ? spare : Buffer.allocUnsafe(size);
    spare = undefined;
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await handle.read(buffer, offset, size - offset, position + offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    const payload = buffer.subarray(0, offset);
    if (offset) pending.set(payload, buffer);
    return payload;
  }

  async function* chunks(handle, size) {
    for (let position = 0; position < size; position += MAX_BUFFER_SIZE) {
      const length = Math.min(MAX_BUFFER_SIZE, size - position);
      const payload = await read(handle, length, position);
      // tar 헤더에 길이가 이미 기록돼 있으므로 짧은 파일을 그대로 전송할 수 없다.
      if (payload.length < length) throw new Error("Log truncated while archiving");
      yield payload;
    }
  }

  return { sink, read, chunks };
}

async function writeEntries(pack, pool, directory, files) {
  let count = 0;
  for (const name of files) {
    const handle = await openLog(path.join(directory, name));
    if (!handle) continue;
    try {
      const stat = await handle.stat();
      if (!stat.isFile()) continue;
      const header = { name, mtime: stat.mtime, mode: 0o600 };

      // 열린 파일의 크기를 기준으로 이후에 추가되는 로그는 다음 전송에 포함한다.
      let input;
      if (stat.size > MAX_BUFFER_SIZE) {
        header.size = stat.size;
        input = pool.chunks(handle, stat.size);
      } else {
        const payload = await pool.read(handle, stat.size);
        header.size = payload.length;
        input = [payload];
      }
      await pipeline(input, pack.entry(header));
      count++;
    } finally {
      await handle.close();
    }
  }
  pack.finalize();
  return count;
}

module.exports = async function compressAllLogs(directory, filename) {
  const { name, ext } = path.parse(filename);
  const pattern = new RegExp(`^${escapeRegex(name)}\\d*${escapeRegex(ext)}$`);
  const files = (await fs.readdir(directory)).filter(file => pattern.test(file));
  if (!files.length) return null;

  const pack = tar.pack();
  const gzip = createGzip({ chunkSize: 128 * 1024 });
  const pool = createBufferPool(gzip);
  // 전송마다 독립된 Blob을 만들어 동시 요청이 같은 임시 파일을 덮어쓰지 않도록 한다.
  const jobs = [blob(gzip), pipeline(pack, pool.sink), writeEntries(pack, pool, directory, files)];
  try {
    const [archive, , count] = await Promise.all(jobs);
    return count ? archive.slice(0, archive.size, "application/gzip") : null;
  } catch (error) {
    pack.destroy(error);
    gzip.destroy(error);
    await Promise.allSettled(jobs);
    throw error;
  }
};
