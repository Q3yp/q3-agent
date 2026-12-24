import { open } from 'node:fs/promises';

// Walk backwards by byte position. Memory is bounded by one record plus a 64 KiB block.
// A live writer's incomplete final record is invisible until its newline arrives.
export async function* reverseEntries(path, before = Infinity) {
  let file;
  try {
    file = await open(path, 'r');
  } catch (e) {
    if (e.code === 'ENOENT') return;
    throw e;
  }
  try {
    const size = (await file.stat()).size;
    let pos = Math.min(size, before),
      pending = Buffer.alloc(0),
      atTail = pos === size;
    while (pos > 0) {
      const start = Math.max(0, pos - 65536),
        block = Buffer.alloc(pos - start);
      await file.read(block, 0, block.length, start);
      const data = Buffer.concat([block, pending]);
      let end = data.length;
      for (let i = data.length - 1; i >= 0; i--) {
        if (data[i] !== 10) continue;
        const line = data.subarray(i + 1, end);
        if (!atTail && line.length) yield { entry: JSON.parse(line.toString()), offset: start + i + 1 };
        atTail = false;
        end = i;
      }
      pending = data.subarray(0, end);
      pos = start;
    }
    if (!atTail && pending.length) yield { entry: JSON.parse(pending.toString()), offset: 0 };
  } finally {
    await file.close();
  }
}

export async function entryAt(path, offset) {
  const file = await open(path, 'r');
  try {
    const parts = [];
    let pos = offset;
    while (true) {
      const b = Buffer.alloc(65536),
        { bytesRead } = await file.read(b, 0, b.length, pos);
      if (!bytesRead) throw new Error('Incomplete session entry');
      const end = b.subarray(0, bytesRead).indexOf(10);
      parts.push(b.subarray(0, end < 0 ? bytesRead : end));
      if (end >= 0) return JSON.parse(Buffer.concat(parts).toString());
      pos += bytesRead;
    }
  } finally {
    await file.close();
  }
}
