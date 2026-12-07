// rebuilds the RomFS of an unencrypted, single-content CIA.
const INVALID = 0xFFFFFFFF;
const IVFC_BLOCK_LOG2 = 12;
const IVFC_BLOCK = 1 << IVFC_BLOCK_LOG2;
const IVFC_HEADER_SIZE = 0x60;
const L3_HEADER_SIZE = 0x28;
const READ_CHUNK = 1024 * 1024;
const TMD_SIGNATURE_SIZES = { 0x10000: 0x240, 0x10001: 0x140, 0x10002: 0x80, 0x10003: 0x240, 0x10004: 0x140, 0x10005: 0x80 };

const align = (value, alignment) => Math.ceil(value / alignment) * alignment;

function getU64(view, offset, littleEndian) {
  const lo = view.getUint32(offset + (littleEndian ? 0 : 4), littleEndian);
  const hi = view.getUint32(offset + (littleEndian ? 4 : 0), littleEndian);
  return hi * 0x100000000 + lo;
}

function setU64(view, offset, value, littleEndian) {
  view.setUint32(offset + (littleEndian ? 0 : 4), value % 0x100000000, littleEndian);
  view.setUint32(offset + (littleEndian ? 4 : 0), Math.floor(value / 0x100000000), littleEndian);
}

function viewOf(bytes) {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

// incremental streamed SHA-256

const K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

export class Sha256 {
  constructor() {
    this.h = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
    this.w = new Uint32Array(64);
    this.block = new Uint8Array(64);
    this.blockLength = 0;
    this.length = 0;
  }

  compress(bytes, offset) {
    const w = this.w, h = this.h;
    for (let i = 0; i < 16; i++, offset += 4) {
      w[i] = (bytes[offset] << 24) | (bytes[offset + 1] << 16) | (bytes[offset + 2] << 8) | bytes[offset + 3];
    }
    for (let i = 16; i < 64; i++) {
      const a = w[i - 15], b = w[i - 2];
      const s0 = ((a >>> 7) | (a << 25)) ^ ((a >>> 18) | (a << 14)) ^ (a >>> 3);
      const s1 = ((b >>> 17) | (b << 15)) ^ ((b >>> 19) | (b << 13)) ^ (b >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) | 0;
    }
    let a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
    for (let i = 0; i < 64; i++) {
      const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
      const t1 = (hh + s1 + ((e & f) ^ (~e & g)) + K[i] + w[i]) | 0;
      const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
      const t2 = (s0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
      hh = g; g = f; f = e; e = (d + t1) | 0;
      d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    h[0] += a; h[1] += b; h[2] += c; h[3] += d; h[4] += e; h[5] += f; h[6] += g; h[7] += hh;
  }

  update(bytes) {
    let i = 0;
    this.length += bytes.length;
    if (this.blockLength) {
      const count = Math.min(64 - this.blockLength, bytes.length);
      this.block.set(bytes.subarray(0, count), this.blockLength);
      this.blockLength += count;
      i = count;
      if (this.blockLength < 64) return this;
      this.compress(this.block, 0);
      this.blockLength = 0;
    }
    for (; i + 64 <= bytes.length; i += 64) this.compress(bytes, i);
    if (i < bytes.length) {
      this.block.set(bytes.subarray(i), 0);
      this.blockLength = bytes.length - i;
    }
    return this;
  }

  digest() {
    const bits = this.length * 8;
    const tail = new Uint8Array((this.blockLength < 56 ? 64 : 128) - this.blockLength);
    tail[0] = 0x80;
    const view = viewOf(tail);
    view.setUint32(tail.length - 8, Math.floor(bits / 0x100000000));
    view.setUint32(tail.length - 4, bits >>> 0);
    this.update(tail);
    const out = new Uint8Array(32);
    const outView = viewOf(out);
    for (let i = 0; i < 8; i++) outView.setUint32(i * 4, this.h[i]);
    return out;
  }
}

export function sha256(bytes) {
  return new Sha256().update(bytes).digest();
}

//base cia parsing

export function parseCia(cia) {
  const view = viewOf(cia);
  const headerSize = view.getUint32(0, true);
  const certSize = view.getUint32(0x08, true);
  const ticketSize = view.getUint32(0x0C, true);
  const tmdSize = view.getUint32(0x10, true);
  const metaSize = view.getUint32(0x14, true);
  const contentSize = getU64(view, 0x18, true);
  const tmdOffset = align(align(align(headerSize, 64) + certSize, 64) + ticketSize, 64);
  const contentOffset = align(tmdOffset + tmdSize, 64);
  const metaOffset = align(contentOffset + contentSize, 64);
  if (metaOffset + metaSize > cia.length) throw new Error('Base CIA is truncated.');

  const signatureSize = TMD_SIGNATURE_SIZES[view.getUint32(tmdOffset, false)];
  if (!signatureSize) throw new Error('Base CIA has an unknown TMD signature type.');
  const tmdHeader = tmdOffset + signatureSize;
  const contentCount = view.getUint16(tmdHeader + 0x9E, false);
  if (contentCount !== 1) throw new Error('Base CIA must contain exactly one content (found ' + contentCount + ').');
  const chunkRecords = tmdHeader + 0xC4 + 64 * 0x24;
  if (view.getUint16(chunkRecords + 0x06, false) & 0x0001) throw new Error('Base CIA content is encrypted.');
  if (getU64(view, chunkRecords + 0x08, false) !== contentSize) throw new Error('Base CIA content size does not match its TMD.');

  const ncch = contentOffset;
  if (String.fromCharCode(...cia.subarray(ncch + 0x100, ncch + 0x104)) !== 'NCCH') throw new Error('Base CIA content is not an NCCH.');
  if (!(cia[ncch + 0x18F] & 0x04)) throw new Error('Base CIA NCCH is encrypted (NoCrypto flag not set).');
  const mediaUnit = 0x200 << cia[ncch + 0x18E];
  const romfsOffset = view.getUint32(ncch + 0x1B0, true) * mediaUnit;
  if (!romfsOffset) throw new Error('Base CIA has no RomFS.');

  return {
    bytes: cia, headerSize, tmdOffset, tmdHeader, chunkRecords, contentOffset, metaSize,
    head: cia.subarray(0, contentOffset), meta: cia.subarray(metaOffset, metaOffset + metaSize),
    ncchPrefix: cia.subarray(ncch, ncch + romfsOffset), mediaUnit,
    romfs: cia.subarray(ncch + romfsOffset, ncch + romfsOffset + view.getUint32(ncch + 0x1B4, true) * mediaUnit),
  };
}

//lists the files in a RomFS image as { name, bytes }
export function readRomfsFiles(romfs) {
  const view = viewOf(romfs);
  if (String.fromCharCode(...romfs.subarray(0, 4)) !== 'IVFC') throw new Error('Base CIA RomFS has no IVFC header.');
  const masterSize = view.getUint32(0x08, true);
  const l3Block = 1 << view.getUint32(0x3C + 0x10, true);
  const l3 = romfs.subarray(align(IVFC_HEADER_SIZE + masterSize, l3Block));
  const l3View = viewOf(l3);
  const dirMeta = l3View.getUint32(0x0C, true);
  const fileMeta = l3View.getUint32(0x1C, true);
  const fileData = l3View.getUint32(0x24, true);
  const files = [];
  const name = (offset, length) => String.fromCharCode(...new Uint16Array(l3.slice(offset, offset + length).buffer));

  (function walk(dirOffset, prefix, depth) {
    if (depth > 64) throw new Error('Base CIA RomFS is too deep.');
    const at = dirMeta + dirOffset;
    for (let file = l3View.getUint32(at + 0x0C, true); file !== INVALID;) {
      const f = fileMeta + file;
      const dataOffset = fileData + getU64(l3View, f + 0x08, true);
      const size = getU64(l3View, f + 0x10, true);
      files.push({ name: prefix + name(f + 0x20, l3View.getUint32(f + 0x1C, true)), bytes: l3.subarray(dataOffset, dataOffset + size) });
      file = l3View.getUint32(f + 0x04, true);
    }
    for (let child = l3View.getUint32(at + 0x08, true); child !== INVALID;) {
      const c = dirMeta + child;
      walk(child, prefix + name(c + 0x18, l3View.getUint32(c + 0x14, true)) + '/', depth + 1);
      child = l3View.getUint32(c + 0x04, true);
    }
  })(0, '', 0);
  return files;
}

// RomFS level 3 layout

function utf16(name) {
  const units = new Uint16Array(name.length);
  for (let i = 0; i < name.length; i++) units[i] = name.charCodeAt(i);
  return units;
}

function hashTableCount(count) {
  if (count < 3) return 3;
  if (count < 19) return count | 1;
  while ([2, 3, 5, 7, 11, 13, 17].some(prime => count % prime === 0)) count++;
  return count;
}

function pathHash(parentOffset, units) {
  let hash = (parentOffset ^ 123456789) >>> 0;
  for (let i = 0; i < units.length; i++) {
    hash = ((hash >>> 5) | (hash << 27)) >>> 0;
    hash = (hash ^ units[i]) >>> 0;
  }
  return hash;
}

function layoutRomfs(entries) {
  const root = { units: new Uint16Array(0), dirs: new Map(), files: [] };
  for (const entry of entries) {
    const parts = entry.name.replace(/\\/g, '/').split('/').filter(Boolean);
    if (!parts.length) throw new Error('Invalid RomFS path: ' + entry.name);
    let dir = root;
    for (const part of parts.slice(0, -1)) {
      if (!dir.dirs.has(part)) dir.dirs.set(part, { name: part, units: utf16(part), dirs: new Map(), files: [] });
      dir = dir.dirs.get(part);
    }
    dir.files.push({ name: parts[parts.length - 1], units: utf16(parts[parts.length - 1]), entry });
  }

  const dirs = [], files = [];
  let dirMetaSize = 0, fileMetaSize = 0;
  (function order(dir) {
    dir.offset = dirMetaSize;
    dirMetaSize += 0x18 + align(dir.units.length * 2, 4);
    dirs.push(dir);
    dir.children = [...dir.dirs.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
    dir.files.sort((a, b) => (a.name < b.name ? -1 : 1));
    for (const file of dir.files) {
      file.parent = dir;
      file.offset = fileMetaSize;
      fileMetaSize += 0x20 + align(file.units.length * 2, 4);
      files.push(file);
    }
    for (const child of dir.children) {
      child.parent = dir;
      order(child);
    }
  })(root);

  const dirHashCount = hashTableCount(dirs.length);
  const fileHashCount = hashTableCount(files.length);
  const dirHashOffset = L3_HEADER_SIZE;
  const dirMetaOffset = dirHashOffset + dirHashCount * 4;
  const fileHashOffset = dirMetaOffset + dirMetaSize;
  const fileMetaOffset = fileHashOffset + fileHashCount * 4;
  const fileDataOffset = align(fileMetaOffset + fileMetaSize, 0x10);

  let dataSize = 0;
  for (const file of files) {
    dataSize = align(dataSize, 0x10);
    file.dataOffset = dataSize;
    dataSize += file.entry.size;
  }

  const meta = new Uint8Array(fileDataOffset);
  const view = viewOf(meta);
  [L3_HEADER_SIZE, dirHashOffset, dirHashCount * 4, dirMetaOffset, dirMetaSize,
    fileHashOffset, fileHashCount * 4, fileMetaOffset, fileMetaSize, fileDataOffset]
    .forEach((value, i) => view.setUint32(i * 4, value, true));
  const dirTable = new Uint32Array(dirHashCount).fill(INVALID);
  const fileTable = new Uint32Array(fileHashCount).fill(INVALID);
  const writeName = (at, units) => units.forEach((unit, i) => view.setUint16(at + i * 2, unit, true));

  for (const dir of dirs) {
    const at = dirMetaOffset + dir.offset;
    const parentOffset = dir.parent ? dir.parent.offset : 0;
    const siblings = dir.parent ? dir.parent.children : [];
    const next = siblings[siblings.indexOf(dir) + 1];
    const bucket = pathHash(parentOffset, dir.units) % dirHashCount;
    view.setUint32(at, parentOffset, true);
    view.setUint32(at + 0x04, next ? next.offset : INVALID, true);
    view.setUint32(at + 0x08, dir.children.length ? dir.children[0].offset : INVALID, true);
    view.setUint32(at + 0x0C, dir.files.length ? dir.files[0].offset : INVALID, true);
    view.setUint32(at + 0x10, dirTable[bucket], true);
    view.setUint32(at + 0x14, dir.units.length * 2, true);
    writeName(at + 0x18, dir.units);
    dirTable[bucket] = dir.offset;
  }
  for (const file of files) {
    const at = fileMetaOffset + file.offset;
    const siblings = file.parent.files;
    const next = siblings[siblings.indexOf(file) + 1];
    const bucket = pathHash(file.parent.offset, file.units) % fileHashCount;
    view.setUint32(at, file.parent.offset, true);
    view.setUint32(at + 0x04, next ? next.offset : INVALID, true);
    setU64(view, at + 0x08, file.dataOffset, true);
    setU64(view, at + 0x10, file.entry.size, true);
    view.setUint32(at + 0x18, fileTable[bucket], true);
    view.setUint32(at + 0x1C, file.units.length * 2, true);
    writeName(at + 0x20, file.units);
    fileTable[bucket] = file.offset;
  }
  dirTable.forEach((value, i) => view.setUint32(dirHashOffset + i * 4, value, true));
  fileTable.forEach((value, i) => view.setUint32(fileHashOffset + i * 4, value, true));

  return { meta, files, size: fileDataOffset + dataSize };
}

//VFC tree + CIA assembly 

function hashLevel(level) {
  const hashes = new Uint8Array(Math.ceil(level.length / IVFC_BLOCK) * 32);
  const padded = new Uint8Array(IVFC_BLOCK);
  for (let i = 0, out = 0; i < level.length; i += IVFC_BLOCK, out += 32) {
    let block = level.subarray(i, i + IVFC_BLOCK);
    if (block.length < IVFC_BLOCK) {
      padded.fill(0);
      padded.set(block);
      block = padded;
    }
    hashes.set(sha256(block), out);
  }
  return hashes;
}

export function planCia(base, entries) {
  const layout = layoutRomfs(entries);
  const l3Size = layout.size;
  const l2Size = Math.ceil(l3Size / IVFC_BLOCK) * 32;
  const l1Size = Math.ceil(l2Size / IVFC_BLOCK) * 32;
  const masterSize = Math.ceil(l1Size / IVFC_BLOCK) * 32;
  const l3Physical = align(IVFC_HEADER_SIZE + masterSize, IVFC_BLOCK);
  const l1Physical = align(l3Physical + l3Size, IVFC_BLOCK);
  const l2Physical = align(l1Physical + l1Size, IVFC_BLOCK);
  const romfsSize = align(l2Physical + l2Size, IVFC_BLOCK);
  const romfsStart = base.contentOffset + base.ncchPrefix.length;
  const contentSize = base.ncchPrefix.length + romfsSize;
  const metaOffset = align(base.contentOffset + contentSize, 64);
  return {
    layout, l1Size, l2Size, l3Size, masterSize, l1Physical, l2Physical, l3Physical,
    romfsStart, romfsSize, contentSize, metaOffset, totalSize: metaOffset + base.metaSize,
  };
}

export function buildCia(base, plan, openEntry, output, onProgress = () => {}) {
  const { layout } = plan;
  const l2 = new Uint8Array(plan.l2Size);
  const block = new Uint8Array(IVFC_BLOCK);
  const chunk = new Uint8Array(READ_CHUNK);
  const l3Start = plan.romfsStart + plan.l3Physical;
  let l3Position = 0, blockLength = 0, l2Position = 0;
  const totalWork = plan.l3Size + plan.contentSize;

  // stream level 3 to the output while hashing it into level 2.
  function emit(bytes) {
    output.writeAt(l3Start + l3Position, bytes);
    l3Position += bytes.length;
    for (let i = 0; i < bytes.length;) {
      const count = Math.min(IVFC_BLOCK - blockLength, bytes.length - i);
      block.set(bytes.subarray(i, i + count), blockLength);
      blockLength += count;
      i += count;
      if (blockLength === IVFC_BLOCK) {
        l2.set(sha256(block), l2Position);
        l2Position += 32;
        blockLength = 0;
      }
    }
  }

  emit(layout.meta);
  for (const file of layout.files) {
    const padding = layout.meta.length + file.dataOffset - l3Position;
    if (padding) emit(new Uint8Array(padding));
    const reader = openEntry(file.entry);
    try {
      for (let offset = 0; offset < file.entry.size;) {
        const part = chunk.subarray(0, Math.min(chunk.length, file.entry.size - offset));
        if (reader.read(part, offset) !== part.length) throw new Error('Incomplete file while building CIA: ' + file.entry.name);
        emit(part);
        offset += part.length;
        onProgress(l3Position, totalWork, 'RomFS');
      }
    } finally {
      reader.close?.();
    }
  }
  if (l3Position !== plan.l3Size) throw new Error('RomFS size mismatch.');
  if (blockLength) {
    block.fill(0, blockLength);
    l2.set(sha256(block), l2Position);
  }

  const l1 = hashLevel(l2);
  const master = hashLevel(l1);
  output.writeAt(plan.romfsStart + plan.l1Physical, l1);
  output.writeAt(plan.romfsStart + plan.l2Physical, l2);

  const ivfc = new Uint8Array(IVFC_HEADER_SIZE + plan.masterSize);
  const ivfcView = viewOf(ivfc);
  ivfc.set([0x49, 0x56, 0x46, 0x43]);
  ivfcView.setUint32(0x04, 0x10000, true);
  ivfcView.setUint32(0x08, plan.masterSize, true);
  const l2Logical = align(plan.l1Size, IVFC_BLOCK);
  const l3Logical = align(l2Logical + plan.l2Size, IVFC_BLOCK);
  [[0, plan.l1Size], [l2Logical, plan.l2Size], [l3Logical, plan.l3Size]].forEach(([logical, size], i) => {
    setU64(ivfcView, 0x0C + i * 0x18, logical, true);
    setU64(ivfcView, 0x14 + i * 0x18, size, true);
    ivfcView.setUint32(0x1C + i * 0x18, IVFC_BLOCK_LOG2, true);
  });
  ivfcView.setUint32(0x54, 0x5C, true);
  ivfc.set(master, IVFC_HEADER_SIZE);
  output.writeAt(plan.romfsStart, ivfc);

  // NCCH header: content size, RomFS size, RomFS hash region and superblock hash.
  const mediaUnit = base.mediaUnit;
  const hashRegionSize = align(ivfc.length, mediaUnit);
  const superblock = new Uint8Array(hashRegionSize);
  superblock.set(ivfc);
  const ncch = base.ncchPrefix.slice();
  const ncchView = viewOf(ncch);
  ncchView.setUint32(0x104, plan.contentSize / mediaUnit, true);
  ncchView.setUint32(0x1B4, plan.romfsSize / mediaUnit, true);
  ncchView.setUint32(0x1B8, hashRegionSize / mediaUnit, true);
  ncch.set(sha256(superblock), 0x1E0);
  output.writeAt(base.contentOffset, ncch);
  output.writeAt(plan.metaOffset, base.meta);

  // hash the complete NCCH back from the output for the TMD.
  const contentHash = new Sha256();
  for (let offset = 0; offset < plan.contentSize;) {
    const part = chunk.subarray(0, Math.min(chunk.length, plan.contentSize - offset));
    output.readAt(base.contentOffset + offset, part);
    contentHash.update(part);
    offset += part.length;
    onProgress(plan.l3Size + offset, totalWork, 'Hashing');
  }

  const head = base.head.slice();
  const headView = viewOf(head);
  setU64(headView, 0x18, plan.contentSize, true);
  const chunkRecords = base.chunkRecords;
  setU64(headView, chunkRecords + 0x08, plan.contentSize, false);
  head.set(contentHash.digest(), chunkRecords + 0x10);
  const infoRecords = base.tmdHeader + 0xC4;
  head.set(sha256(head.subarray(chunkRecords, chunkRecords + 0x30)), infoRecords + 0x04);
  head.set(sha256(head.subarray(infoRecords, infoRecords + 64 * 0x24)), base.tmdHeader + 0xA4);
  output.writeAt(0, head);
}
