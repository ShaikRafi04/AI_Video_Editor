import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { inflateRawSync } from 'node:zlib';

export interface ZipEntry {
  name: string;
  isDirectory: boolean;
  data: Buffer;
}

export interface ExtractMapping {
  from: string;
  to: string;
}

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;

function invalid(message: string): never {
  throw new Error(`Invalid ZIP archive: ${message}`);
}

function assertSafeZipName(name: string): void {
  if (!name || name.startsWith('/') || name.includes('\\') || /^[A-Za-z]:/.test(name)) {
    invalid(`unsafe entry name "${name}"`);
  }
  if (name.split('/').includes('..')) {
    invalid(`entry escapes the archive root: "${name}"`);
  }
}

function findEndOfCentralDirectory(buffer: Buffer): number {
  for (let offset = buffer.length - 22; offset >= 0; offset -= 1) {
    if (buffer.readUInt32LE(offset) !== EOCD_SIGNATURE) continue;
    const commentLength = buffer.readUInt16LE(offset + 20);
    if (offset + 22 + commentLength === buffer.length) return offset;
  }
  return -1;
}

/** Read all file entries from a standard (non-ZIP64) ZIP archive. */
export function readZipEntries(buffer: Buffer): ZipEntry[] {
  if (buffer.length < 22) invalid('file is too short');
  const eocdOffset = findEndOfCentralDirectory(buffer);
  if (eocdOffset < 0) invalid('end of central directory not found');

  const totalEntries = buffer.readUInt16LE(eocdOffset + 10);
  const centralSize = buffer.readUInt32LE(eocdOffset + 12);
  const centralOffset = buffer.readUInt32LE(eocdOffset + 16);
  if (totalEntries === 0xffff || centralOffset === 0xffffffff || centralSize === 0xffffffff) {
    invalid('ZIP64 archives are not supported');
  }
  if (centralOffset + centralSize > buffer.length) invalid('central directory is out of bounds');

  const entries: ZipEntry[] = [];
  let offset = centralOffset;

  for (let index = 0; index < totalEntries; index += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== CENTRAL_SIGNATURE) {
      invalid('bad central directory entry');
    }

    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const uncompressedSize = buffer.readUInt32LE(offset + 24);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const nameStart = offset + 46;
    const nameEnd = nameStart + nameLength;
    if (nameEnd > buffer.length) invalid('entry name is out of bounds');

    const name = buffer.subarray(nameStart, nameEnd).toString('utf8');
    assertSafeZipName(name);
    const isDirectory = name.endsWith('/');
    let data = Buffer.alloc(0);

    if (!isDirectory) {
      if (
        localOffset + 30 > buffer.length ||
        buffer.readUInt32LE(localOffset) !== LOCAL_SIGNATURE
      ) {
        invalid(`bad local header for "${name}"`);
      }
      const localNameLength = buffer.readUInt16LE(localOffset + 26);
      const localExtraLength = buffer.readUInt16LE(localOffset + 28);
      const dataOffset = localOffset + 30 + localNameLength + localExtraLength;
      const dataEnd = dataOffset + compressedSize;
      if (dataEnd > buffer.length) invalid(`entry data is out of bounds for "${name}"`);

      const compressed = buffer.subarray(dataOffset, dataEnd);
      if (method === 0) {
        data = Buffer.from(compressed);
      } else if (method === 8) {
        try {
          data = inflateRawSync(compressed);
        } catch {
          invalid(`cannot inflate "${name}"`);
        }
      } else {
        invalid(`unsupported compression method ${method} for "${name}"`);
      }
      if (data.length !== uncompressedSize) invalid(`size mismatch for "${name}"`);
    }

    entries.push({ name, isDirectory, data });
    offset = nameEnd + extraLength + commentLength;
  }

  return entries;
}

function normalizeTarget(mapping: ExtractMapping, relative?: string): string {
  const base = mapping.to.replace(/\/+$/, '');
  const combined = relative ? `${base}/${relative}` : base;
  const normalized = path.posix.normalize(combined);
  if (
    combined.includes('\\') ||
    /^[A-Za-z]:/.test(normalized) ||
    path.win32.isAbsolute(combined) ||
    normalized === '.' ||
    normalized === '..' ||
    normalized.startsWith('../') ||
    path.posix.isAbsolute(normalized)
  ) {
    throw new Error(`Unsafe extraction target: ${combined}`);
  }
  return normalized;
}

/** Extract the requested mappings into destination and return the installed relative paths. */
export async function extractZip(
  buffer: Buffer,
  mappings: readonly ExtractMapping[],
  destination: string,
): Promise<string[]> {
  const entries = readZipEntries(buffer);
  const files = new Map<string, Buffer>();

  for (const mapping of mappings) {
    if (mapping.from.endsWith('/')) {
      const matches = entries.filter(
        (entry) => !entry.isDirectory && entry.name.startsWith(mapping.from),
      );
      if (matches.length === 0) {
        throw new Error(`ZIP archive does not contain directory ${mapping.from}`);
      }
      for (const entry of matches) {
        const relative = entry.name.slice(mapping.from.length);
        if (!relative) continue;
        const target = normalizeTarget(mapping, relative);
        if (files.has(target)) throw new Error(`Duplicate extraction target: ${target}`);
        files.set(target, entry.data);
      }
    } else {
      const entry = entries.find(
        (candidate) => !candidate.isDirectory && candidate.name === mapping.from,
      );
      if (!entry) throw new Error(`ZIP archive does not contain ${mapping.from}`);
      const target = normalizeTarget(mapping);
      if (files.has(target)) throw new Error(`Duplicate extraction target: ${target}`);
      files.set(target, entry.data);
    }
  }

  for (const [relative, data] of files) {
    const target = path.join(destination, ...relative.split('/'));
    await mkdir(path.dirname(target), { recursive: true });
    await writeFile(target, data);
  }

  return [...files.keys()].sort();
}
