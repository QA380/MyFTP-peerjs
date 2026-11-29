// Streaming, store-only ZIP writer with ZIP64 support.
// Files are never fully loaded into memory: the CRC is computed by streaming each Blob,
// and the archive is emitted as small headers interleaved with the original Blobs.

export type ZipChunk = Uint8Array<ArrayBuffer> | Blob;

export type ZipSource = {
  name: string;
  getBlob: () => Promise<Blob>;
  lastModified?: Date;
};

const MAX_32 = 0xffffffff;
const MAX_16 = 0xffff;
// Longest file or folder name common file systems accept (ext4/APFS: 255 bytes, NTFS: 255 UTF-16 units)
const MAX_SEGMENT_BYTES = 255;
// Longest entry path (Linux PATH_MAX). Also keeps every header far below its 16-bit length fields.
const MAX_PATH_BYTES = 4096;

let crcTable: Uint32Array | null = null;
const getCrcTable = () => {
  if (crcTable) return crcTable;
  crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    crcTable[n] = c >>> 0;
  }
  return crcTable;
};

const updateCrc = (crc: number, bytes: Uint8Array) => {
  const table = getCrcTable();
  for (let i = 0; i < bytes.length; i++) {
    crc = table[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  }
  return crc;
};

const crc32OfBytes = (bytes: Uint8Array) => (updateCrc(0xffffffff, bytes) ^ 0xffffffff) >>> 0;

const crc32OfBlob = async (blob: Blob): Promise<number> => {
  let crc = 0xffffffff;
  const reader = blob.stream().getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    crc = updateCrc(crc, value);
  }
  return (crc ^ 0xffffffff) >>> 0;
};

const toDosDateTime = (value: Date) => {
  const year = Math.min(Math.max(value.getFullYear(), 1980), 2107);
  return {
    time: (value.getHours() << 11) | (value.getMinutes() << 5) | Math.floor(value.getSeconds() / 2),
    date: ((year - 1980) << 9) | ((value.getMonth() + 1) << 5) | value.getDate(),
  };
};

const writeU64 = (view: DataView, offset: number, value: number) => {
  view.setUint32(offset, value % 0x100000000, true);
  view.setUint32(offset + 4, Math.floor(value / 0x100000000), true);
};

const encoder = new TextEncoder();
const byteLength = (text: string) => encoder.encode(text).length;

// Characters Windows forbids in names (Explorer silently skips such entries), plus control characters
const ILLEGAL_NAME_CHARS = /[<>:"|?*\p{Cc}]/gu;
// Device names Windows cannot use as a file or folder name, with or without an extension
const RESERVED_NAME = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$)(\.|$)/i;

// Cut text to at most maxBytes of UTF-8 without splitting a character
const truncateUtf8 = (text: string, maxBytes: number) => {
  let bytes = 0;
  let end = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    const size = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
    if (bytes + size > maxBytes) break;
    bytes += size;
    end += char.length;
  }
  return text.slice(0, end);
};

// "photo.jpg" -> ["photo", ".jpg"]; a leading dot (".env") is part of the name, not an extension
const splitExtension = (name: string): [string, string] => {
  const dot = name.lastIndexOf(".");
  return dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ""];
};

// stem + suffix + ext, shortening the stem so the result fits in MAX_SEGMENT_BYTES
const fitSegment = (stem: string, ext: string, suffix = "") => {
  const full = stem + suffix + ext;
  if (byteLength(full) <= MAX_SEGMENT_BYTES) return full;
  // An "extension" this long is really part of the name
  if (byteLength(suffix + ext) > MAX_SEGMENT_BYTES / 2) {
    const cut = truncateUtf8(stem + ext, MAX_SEGMENT_BYTES - byteLength(suffix)).replace(/[. ]+$/, "");
    return (cut || "_") + suffix;
  }
  return truncateUtf8(stem, MAX_SEGMENT_BYTES - byteLength(suffix + ext)) + suffix + ext;
};

// One file or folder name, made creatable on Windows, macOS and Linux
const sanitizeSegment = (segment: string) => {
  // Windows also drops trailing dots and spaces, which would merge "a." with "a"
  let name = segment.replace(ILLEGAL_NAME_CHARS, "_").replace(/[. ]+$/, "") || "_";
  if (RESERVED_NAME.test(name)) name = `_${name}`;
  const [stem, ext] = splitExtension(name);
  return fitSegment(stem, ext);
};

// Split a received name into safe path segments, keeping its folder structure
const toSegments = (rawName: string) => {
  const segments = rawName
    // Lone surrogates have no UTF-8 form, and NFC keeps "é" and "e" + U+0301 from being two names
    .replace(/\p{Cs}/gu, "�")
    .normalize("NFC")
    .replace(/\\/g, "/")
    .split("/")
    .map((part) => part.trim())
    .filter((part) => part && part !== "." && part !== "..")
    .map(sanitizeSegment);
  if (segments.length === 0) return ["file"];

  // Longer paths cannot be extracted on most systems; keep the innermost folders
  const sizes = segments.map(byteLength);
  let total = sizes.reduce((sum, size) => sum + size, 0) + segments.length - 1;
  let start = 0;
  while (start < segments.length - 1 && total > MAX_PATH_BYTES) {
    total -= sizes[start] + 1;
    start += 1;
  }
  return segments.slice(start);
};

// Case-insensitive file systems (Windows, macOS) treat these as the same path
const pathKey = (path: string) => path.toLowerCase();

/**
 * Returns a function that turns item names into safe, unique archive paths. A name that would
 * land on an existing file or folder once extracted gets a " (2)", " (3)", ... suffix, and a
 * folder whose name a file already took is renamed the same way for all of its entries.
 */
export const createZipPathResolver = () => {
  const files = new Set<string>();
  const folders = new Set<string>();
  // Folder renamed because a file had its name: key of the original path -> new path
  const renamedFolders = new Map<string, string>();
  // Next suffix to try per clashing name, so many duplicates do not rescan from " (2)"
  const nextSuffix = new Map<string, number>();

  const isTaken = (path: string) => files.has(pathKey(path)) || folders.has(pathKey(path));

  const uniquePath = (parent: string, stem: string, ext: string) => {
    const baseKey = pathKey(parent + stem + ext);
    let n = nextSuffix.get(baseKey) ?? 2;
    let path = parent + fitSegment(stem, ext, ` (${n})`);
    while (isTaken(path)) {
      n += 1;
      path = parent + fitSegment(stem, ext, ` (${n})`);
    }
    nextSuffix.set(baseKey, n + 1);
    return path;
  };

  return (rawName: string) => {
    const segments = toSegments(rawName);
    const fileName = segments.pop() ?? "file";

    let parent = "";
    for (const segment of segments) {
      const path = parent + segment;
      const key = pathKey(path);
      const renamed = renamedFolders.get(key);
      if (renamed !== undefined) {
        parent = `${renamed}/`;
      } else if (files.has(key)) {
        const unique = uniquePath(parent, segment, "");
        renamedFolders.set(key, unique);
        folders.add(pathKey(unique));
        parent = `${unique}/`;
      } else {
        folders.add(key);
        parent = `${path}/`;
      }
    }

    let path = parent + fileName;
    if (isTaken(path)) {
      const [stem, ext] = splitExtension(fileName);
      path = uniquePath(parent, stem, ext);
    }
    files.add(pathKey(path));
    return path;
  };
};

// Info-ZIP Unicode Path extra field (0x7075). Info-ZIP UnZip only honours the UTF-8 flag on
// entries that carry an extra field; without one it decodes the name with a DOS code page.
const unicodePathField = (nameBytes: Uint8Array) => {
  const field = new Uint8Array(9 + nameBytes.length);
  const view = new DataView(field.buffer);
  view.setUint16(0, 0x7075, true);
  view.setUint16(2, 5 + nameBytes.length, true);
  view.setUint8(4, 1); // version
  view.setUint32(5, crc32OfBytes(nameBytes), true); // CRC of the header's own name field
  field.set(nameBytes, 9);
  return field;
};

type CentralRecord = {
  nameBytes: Uint8Array;
  unicodeField: Uint8Array | null;
  crc: number;
  size: number;
  offset: number;
  time: number;
  date: number;
};

/** Writes a ZIP archive by passing each chunk, in order, to `write`. Entries are read one at a time. */
export const writeZip = async (
  entries: ZipSource[],
  write: (chunk: ZipChunk) => Promise<void> | void,
  onProgress?: (done: number, total: number) => void
) => {
  // Paths are capped at MAX_PATH_BYTES (plus short " (n)" suffixes), so the name and extra
  // fields below stay far within their 16-bit length fields
  const resolvePath = createZipPathResolver();
  const records: CentralRecord[] = [];
  let offset = 0;

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const blob = await entry.getBlob();
    const nameBytes = encoder.encode(resolvePath(entry.name));
    const unicodeField = nameBytes.every((byte) => byte < 0x80) ? null : unicodePathField(nameBytes);
    const size = blob.size;
    const crc = await crc32OfBlob(blob);
    const { time, date } = toDosDateTime(entry.lastModified ?? new Date());
    const zip64 = size >= MAX_32;
    const extraLength = (zip64 ? 20 : 0) + (unicodeField?.length ?? 0);

    const header = new Uint8Array(30 + nameBytes.length + extraLength);
    const view = new DataView(header.buffer);
    view.setUint32(0, 0x04034b50, true);
    view.setUint16(4, zip64 ? 45 : 20, true);
    view.setUint16(6, 0x0800, true); // UTF-8 names
    view.setUint16(8, 0, true); // stored, no compression
    view.setUint16(10, time, true);
    view.setUint16(12, date, true);
    view.setUint32(14, crc, true);
    view.setUint32(18, zip64 ? MAX_32 : size, true);
    view.setUint32(22, zip64 ? MAX_32 : size, true);
    view.setUint16(26, nameBytes.length, true);
    view.setUint16(28, extraLength, true);
    header.set(nameBytes, 30);
    let extra = 30 + nameBytes.length;
    if (zip64) {
      view.setUint16(extra, 0x0001, true);
      view.setUint16(extra + 2, 16, true);
      writeU64(view, extra + 4, size);
      writeU64(view, extra + 12, size);
      extra += 20;
    }
    if (unicodeField) {
      header.set(unicodeField, extra);
    }

    await write(header);
    await write(blob);
    records.push({ nameBytes, unicodeField, crc, size, offset, time, date });
    offset += header.length + size;
    onProgress?.(i + 1, entries.length);
  }

  const centralStart = offset;
  for (const record of records) {
    const sizeOverflow = record.size >= MAX_32;
    const offsetOverflow = record.offset >= MAX_32;
    const zip64Length = sizeOverflow || offsetOverflow ? 4 + (sizeOverflow ? 16 : 0) + (offsetOverflow ? 8 : 0) : 0;
    const extraLength = zip64Length + (record.unicodeField?.length ?? 0);

    const header = new Uint8Array(46 + record.nameBytes.length + extraLength);
    const view = new DataView(header.buffer);
    view.setUint32(0, 0x02014b50, true);
    view.setUint16(4, 45, true);
    view.setUint16(6, zip64Length > 0 ? 45 : 20, true);
    view.setUint16(8, 0x0800, true);
    view.setUint16(10, 0, true);
    view.setUint16(12, record.time, true);
    view.setUint16(14, record.date, true);
    view.setUint32(16, record.crc, true);
    view.setUint32(20, sizeOverflow ? MAX_32 : record.size, true);
    view.setUint32(24, sizeOverflow ? MAX_32 : record.size, true);
    view.setUint16(28, record.nameBytes.length, true);
    view.setUint16(30, extraLength, true);
    view.setUint32(42, offsetOverflow ? MAX_32 : record.offset, true);
    header.set(record.nameBytes, 46);
    let p = 46 + record.nameBytes.length;
    if (zip64Length > 0) {
      view.setUint16(p, 0x0001, true);
      view.setUint16(p + 2, zip64Length - 4, true);
      p += 4;
      if (sizeOverflow) {
        writeU64(view, p, record.size);
        writeU64(view, p + 8, record.size);
        p += 16;
      }
      if (offsetOverflow) {
        writeU64(view, p, record.offset);
        p += 8;
      }
    }
    if (record.unicodeField) {
      header.set(record.unicodeField, p);
    }

    await write(header);
    offset += header.length;
  }

  const centralSize = offset - centralStart;
  const count = records.length;

  if (count >= MAX_16 || centralSize >= MAX_32 || centralStart >= MAX_32) {
    const end64 = new Uint8Array(56 + 20);
    const view = new DataView(end64.buffer);
    view.setUint32(0, 0x06064b50, true);
    writeU64(view, 4, 44);
    view.setUint16(12, 45, true);
    view.setUint16(14, 45, true);
    writeU64(view, 24, count);
    writeU64(view, 32, count);
    writeU64(view, 40, centralSize);
    writeU64(view, 48, centralStart);
    // ZIP64 end-of-central-directory locator
    view.setUint32(56, 0x07064b50, true);
    writeU64(view, 64, offset);
    view.setUint32(72, 1, true);
    await write(end64);
  }

  const end = new Uint8Array(22);
  const view = new DataView(end.buffer);
  view.setUint32(0, 0x06054b50, true);
  view.setUint16(8, Math.min(count, MAX_16), true);
  view.setUint16(10, Math.min(count, MAX_16), true);
  view.setUint32(12, Math.min(centralSize, MAX_32), true);
  view.setUint32(16, Math.min(centralStart, MAX_32), true);
  await write(end);
};

/** Builds the archive as a Blob that references the source Blobs, so file data is not copied into memory. */
export const buildZipBlob = async (entries: ZipSource[], onProgress?: (done: number, total: number) => void) => {
  const parts: BlobPart[] = [];
  await writeZip(entries, (chunk) => {
    parts.push(chunk);
  }, onProgress);
  return new Blob(parts, { type: "application/zip" });
};
