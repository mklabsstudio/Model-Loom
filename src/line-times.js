import fs from 'node:fs';

// When each message of a chat file was written and which response it belongs to, by message uuid. The file is read
// in blocks, a line at a time: a long chat is over 100 MB, and read whole it took several times that in memory.
export async function lineTimes(file) {
  const times = new Map();
  let handle;
  try { handle = await fs.promises.open(file, 'r'); } catch { return times; }
  const take = (parts) => {
    const line = (parts.length === 1 ? parts[0] : Buffer.concat(parts)).toString('utf8');
    if (!line.includes('"timestamp"')) return;
    try {
      const entry = JSON.parse(line);
      if (!entry.timestamp) return;
      if (entry.uuid) {
        const info = { time: Date.parse(entry.timestamp), response: entry.message?.id || '' };
        // An API error Claude Code wrote itself ("Prompt is too long", a usage limit): the SDK's messages drop these
        // flags, and without them a reopened chat shows the error as a plain note.
        if (entry.error) info.error = entry.error;
        if (entry.isApiErrorMessage) info.isApiErrorMessage = true;
        times.set(entry.uuid, info);
      }
      // A message sent while a turn ran is saved as a queued_command line; the SDK gives it the uuid it was sent with.
      const source = entry.attachment?.type === 'queued_command' && entry.attachment.source_uuid;
      if (source && !times.has(source)) times.set(source, { time: Date.parse(entry.attachment.timestamp || entry.timestamp), response: '' });
    } catch { /* a line still being written */ }
  };
  try {
    const block = Buffer.alloc(1024 * 1024);
    let parts = [];                     // the line so far, when it spans blocks
    for (;;) {
      const { bytesRead } = await handle.read(block, 0, block.length, null);
      if (!bytesRead) break;
      let start = 0;
      let newline;
      while ((newline = block.indexOf(10, start)) >= 0 && newline < bytesRead) {
        parts.push(block.subarray(start, newline));
        take(parts);
        parts = [];
        start = newline + 1;
      }
      if (start < bytesRead) parts.push(Buffer.from(block.subarray(start, bytesRead)));
    }
    if (parts.length) take(parts);
  } finally {
    await handle.close();
  }
  return times;
}
