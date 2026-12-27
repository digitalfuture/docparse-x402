import { inflateRawSync } from "node:zlib";

const MAX_ENTRIES = 200;
const MAX_ENTRY_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 20 * 1024 * 1024;

export function readZipEntries(buf: Buffer): Map<string, Buffer> {
  if (buf.length < 22) {
    throw new Error("Invalid ZIP/Office archive: file too small.");
  }

  // Locate End of Central Directory (EOCD) signature 0x06054b50
  let eocdOffset = -1;
  const searchStart = Math.max(0, buf.length - 65557);
  for (let i = buf.length - 22; i >= searchStart; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  if (eocdOffset === -1) {
    throw new Error("Invalid ZIP/Office archive: missing EOCD record.");
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10);
  const cdOffset = buf.readUInt32LE(eocdOffset + 16);
  if (totalEntries > MAX_ENTRIES) {
    throw new Error(`Archive exceeds max allowed entries (${MAX_ENTRIES}).`);
  }

  const files = new Map<string, Buffer>();
  let pos = cdOffset;
  let totalUncompressed = 0;

  for (let i = 0; i < totalEntries; i += 1) {
    if (pos + 46 > buf.length || buf.readUInt32LE(pos) !== 0x02014b50) {
      throw new Error("Invalid ZIP central directory entry.");
    }
    const method = buf.readUInt16LE(pos + 10);
    const compressedSize = buf.readUInt32LE(pos + 20);
    const uncompressedSize = buf.readUInt32LE(pos + 24);
    const nameLen = buf.readUInt16LE(pos + 28);
    const extraLen = buf.readUInt16LE(pos + 30);
    const commentLen = buf.readUInt16LE(pos + 32);
    const localHeaderOffset = buf.readUInt32LE(pos + 42);

    const name = buf.subarray(pos + 46, pos + 46 + nameLen).toString("utf8");
    pos += 46 + nameLen + extraLen + commentLen;

    if (name.endsWith("/")) continue;
    if (uncompressedSize > MAX_ENTRY_BYTES) {
      throw new Error(`Archive entry '${name}' exceeds max uncompressed size.`);
    }

    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Invalid local file header for '${name}'.`);
    }
    const lNameLen = buf.readUInt16LE(localHeaderOffset + 26);
    const lExtraLen = buf.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + lNameLen + lExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > buf.length) {
      throw new Error(`Truncated ZIP entry '${name}'.`);
    }

    const rawSlice = buf.subarray(dataStart, dataEnd);
    let data: Buffer;
    if (method === 0) {
      data = Buffer.from(rawSlice);
    } else if (method === 8) {
      data = inflateRawSync(rawSlice, { maxOutputLength: MAX_ENTRY_BYTES });
    } else {
      continue;
    }

    totalUncompressed += data.length;
    if (totalUncompressed > MAX_TOTAL_BYTES) {
      throw new Error("Archive exceeds max total decompressed size (20 MB).");
    }
    files.set(name, data);
  }

  return files;
}
