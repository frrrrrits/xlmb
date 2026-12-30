import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';

export interface ZipEntryMeta {
  filename: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

const EOCD_SIG = 0x06054b50;
const CD_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;
const ZIP64_EOCD_LOCATOR_SIG = 0x07064b50;
const ZIP64_EOCD_SIG = 0x06064b50;

export interface ZipSource {
  size: number;
  readSlice(offset: number, length: number): Promise<Buffer>;
}

export function createBufferZipSource(buf: Buffer): ZipSource {
  return {
    size: buf.length,
    async readSlice(offset: number, length: number): Promise<Buffer> {
      const start = Math.max(0, offset);
      const end = Math.min(buf.length, start + length);
      return buf.subarray(start, end);
    },
  };
}

export function createFileZipSource(fh: fs.FileHandle, totalSize: number): ZipSource {
  return {
    size: totalSize,
    async readSlice(offset: number, length: number): Promise<Buffer> {
      const safeOffset = Math.max(0, offset);
      const safeLen = Math.max(0, Math.min(length, totalSize - safeOffset));
      if (safeLen === 0) return Buffer.alloc(0);
      const out = Buffer.allocUnsafe(safeLen);
      let readTotal = 0;
      while (readTotal < safeLen) {
        const res = await fh.read(out, readTotal, safeLen - readTotal, safeOffset + readTotal);
        if (res.bytesRead === 0) break;
        readTotal += res.bytesRead;
      }
      return readTotal === safeLen ? out : out.subarray(0, readTotal);
    },
  };
}

function sanitizeZipEntryName(rawName: string): string {
  if (rawName.includes('\0')) {
    throw new Error('Entri ZIP mengandung null byte tidak valid.');
  }
  const unified = rawName.replace(/\\/g, '/');
  const normalized = path.posix.normalize(unified);
  if (
    normalized === '..' ||
    normalized.startsWith('../') ||
    path.posix.isAbsolute(normalized)
  ) {
    throw new Error(`Entri ZIP tidak aman (path traversal): ${rawName}`);
  }
  return unified;
}

export async function listZipEntries(source: ZipSource): Promise<ZipEntryMeta[]> {
  if (source.size < 22) {
    throw new Error('Berkas terlalu kecil untuk format ZIP/APK yang valid.');
  }

  const tailLen = Math.min(source.size, 65536 + 22);
  const tailOffset = source.size - tailLen;
  const tail = await source.readSlice(tailOffset, tailLen);

  let eocdLocalOffset = -1;
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) === EOCD_SIG) {
      const commentLen = tail.readUInt16LE(i + 20);
      if (i + 22 + commentLen === tail.length) {
        eocdLocalOffset = i;
        break;
      }
    }
  }
  if (eocdLocalOffset < 0) {
    throw new Error('Signature End of Central Directory ZIP tidak ditemukan.');
  }

  let cdSize = tail.readUInt32LE(eocdLocalOffset + 12);
  let cdOffset = tail.readUInt32LE(eocdLocalOffset + 16);
  let totalEntries = tail.readUInt16LE(eocdLocalOffset + 10);

  // Check Zip64 if 32-bit sentinel values are present
  if (cdOffset === 0xffffffff || cdSize === 0xffffffff || totalEntries === 0xffff) {
    const locPos = eocdLocalOffset - 20;
    if (locPos >= 0 && tail.readUInt32LE(locPos) === ZIP64_EOCD_LOCATOR_SIG) {
      const zip64EocdOffset = Number(tail.readBigUInt64LE(locPos + 8));
      const z64 = await source.readSlice(zip64EocdOffset, 56);
      if (z64.length >= 56 && z64.readUInt32LE(0) === ZIP64_EOCD_SIG) {
        totalEntries = Number(z64.readBigUInt64LE(32));
        cdSize = Number(z64.readBigUInt64LE(40));
        cdOffset = Number(z64.readBigUInt64LE(48));
      }
    }
  }

  if (cdOffset < 0 || cdSize <= 0 || cdOffset + cdSize > source.size) {
    throw new Error('Central Directory ZIP korup atau melebihi ukuran berkas.');
  }
  if (cdSize > 32 * 1024 * 1024 || totalEntries > 100_000) {
    throw new Error('Central Directory ZIP terlalu besar.');
  }

  const cdBuf = await source.readSlice(cdOffset, cdSize);
  const entries: ZipEntryMeta[] = [];
  let p = 0;

  while (p + 46 <= cdBuf.length && entries.length < totalEntries + 16) {
    if (cdBuf.readUInt32LE(p) !== CD_SIG) break;
    const method = cdBuf.readUInt16LE(p + 10);
    let compSize = cdBuf.readUInt32LE(p + 20);
    let uncompSize = cdBuf.readUInt32LE(p + 24);
    const nameLen = cdBuf.readUInt16LE(p + 28);
    const extraLen = cdBuf.readUInt16LE(p + 30);
    const commentLen = cdBuf.readUInt16LE(p + 32);
    let localOff = cdBuf.readUInt32LE(p + 42);
    const flags = cdBuf.readUInt16LE(p + 8);

    const nameEnd = p + 46 + nameLen;
    if (nameEnd > cdBuf.length) break;

    const useUtf8 = (flags & 0x0800) !== 0;
    const rawName = cdBuf.subarray(p + 46, nameEnd).toString(useUtf8 ? 'utf8' : 'latin1');
    const filename = sanitizeZipEntryName(rawName);

    // Parse Zip64 extended info extra field if needed
    if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOff === 0xffffffff) {
      let ep = nameEnd;
      const extraEnd = Math.min(cdBuf.length, nameEnd + extraLen);
      while (ep + 4 <= extraEnd) {
        const hdrId = cdBuf.readUInt16LE(ep);
        const dataSz = cdBuf.readUInt16LE(ep + 2);
        ep += 4;
        if (hdrId === 0x0001 && ep + dataSz <= extraEnd) {
          let zp = ep;
          if (uncompSize === 0xffffffff && zp + 8 <= ep + dataSz) {
            uncompSize = Number(cdBuf.readBigUInt64LE(zp));
            zp += 8;
          }
          if (compSize === 0xffffffff && zp + 8 <= ep + dataSz) {
            compSize = Number(cdBuf.readBigUInt64LE(zp));
            zp += 8;
          }
          if (localOff === 0xffffffff && zp + 8 <= ep + dataSz) {
            localOff = Number(cdBuf.readBigUInt64LE(zp));
          }
          break;
        }
        ep += dataSz;
      }
    }

    entries.push({
      filename,
      compressionMethod: method,
      compressedSize: compSize,
      uncompressedSize: uncompSize,
      localHeaderOffset: localOff,
    });

    p = nameEnd + extraLen + commentLen;
  }

  return entries;
}

export async function readZipEntry(
  source: ZipSource,
  entry: ZipEntryMeta,
  maxUncompressedBytes: number
): Promise<Buffer> {
  if (entry.uncompressedSize > maxUncompressedBytes || entry.compressedSize > maxUncompressedBytes) {
    throw new Error(
      `Ukuran entri ${entry.filename} melebihi batas aman (${Math.round(maxUncompressedBytes / (1024 * 1024))} MB).`
    );
  }
  const localHdr = await source.readSlice(entry.localHeaderOffset, 30);
  if (localHdr.length < 30 || localHdr.readUInt32LE(0) !== LOCAL_SIG) {
    throw new Error(`Header lokal ZIP tidak valid untuk ${entry.filename}.`);
  }
  const nameLen = localHdr.readUInt16LE(26);
  const extraLen = localHdr.readUInt16LE(28);
  const dataStart = entry.localHeaderOffset + 30 + nameLen + extraLen;

  if (dataStart + entry.compressedSize > source.size) {
    throw new Error(`Data terkompresi korup untuk ${entry.filename}.`);
  }

  const compressed = await source.readSlice(dataStart, entry.compressedSize);
  if (entry.compressionMethod === 0) {
    return compressed;
  }
  if (entry.compressionMethod === 8) {
    const out = zlib.inflateRawSync(compressed, { maxOutputLength: maxUncompressedBytes });
    if (entry.uncompressedSize > 0 && out.length !== entry.uncompressedSize) {
      throw new Error(`Ukuran hasil dekompresi tidak cocok untuk ${entry.filename}.`);
    }
    return out;
  }
  throw new Error(`Metode kompresi ZIP (${entry.compressionMethod}) tidak didukung untuk ${entry.filename}.`);
}
