// VCDIFF (RFC 3284) decoder for xdelta3 patches

const NOOP = 0, ADD = 1, RUN = 2, COPY = 3;
const VCD_SOURCE = 0x01, VCD_TARGET = 0x02, VCD_ADLER32 = 0x04;
const NEAR_SIZE = 4, SAME_SIZE = 3;

// default instruction code table (RFC 3284 section 5.6), flattened as [type1, size1, mode1, type2, size2, mode2] per opcode.
const CODE_TABLE = (() => {
  const rows = [[RUN, 0, 0, NOOP, 0, 0]];
  for (let size = 0; size < 18; size++) rows.push([ADD, size, 0, NOOP, 0, 0]);
  for (let mode = 0; mode < 9; mode++) {
    rows.push([COPY, 0, mode, NOOP, 0, 0]);
    for (let size = 4; size < 19; size++) rows.push([COPY, size, mode, NOOP, 0, 0]);
  }
  for (let mode = 0; mode < 6; mode++) {
    for (let add = 1; add < 5; add++) {
      for (let copy = 4; copy < 7; copy++) rows.push([ADD, add, 0, COPY, copy, mode]);
    }
  }
  for (let mode = 6; mode < 9; mode++) {
    for (let add = 1; add < 5; add++) rows.push([ADD, add, 0, COPY, 4, mode]);
  }
  for (let mode = 0; mode < 9; mode++) rows.push([COPY, 4, mode, ADD, 1, 0]);
  if (rows.length !== 256) throw new Error('Invalid VCDIFF code table.');
  return Int32Array.from(rows.flat());
})();

function patchError(message) {
  return new Error('Invalid xdelta patch: ' + message);
}

class Reader {
  constructor(bytes, start = 0, end = bytes.length) {
    this.bytes = bytes;
    this.pos = start;
    this.end = end;
  }

  byte() {
    if (this.pos >= this.end) throw patchError('unexpected end of data.');
    return this.bytes[this.pos++];
  }

  varint() {
    let value = 0;
    for (let i = 0; i < 9; i++) {
      const b = this.byte();
      value = value * 128 + (b & 0x7F);
      if (!(b & 0x80)) {
        if (!Number.isSafeInteger(value)) throw patchError('integer overflow.');
        return value;
      }
    }
    throw patchError('integer too long.');
  }

  take(length) {
    if (length > this.end - this.pos) throw patchError('section extends past end of patch.');
    const out = this.bytes.subarray(this.pos, this.pos + length);
    this.pos += length;
    return out;
  }
}

export function adler32(bytes) {
  let a = 1, b = 0;
  for (let i = 0; i < bytes.length;) {
    const end = Math.min(bytes.length, i + 5552);
    for (; i < end; i++) {
      a += bytes[i];
      b += a;
    }
    a %= 65521;
    b %= 65521;
  }
  return ((b << 16) | a) >>> 0;
}

function readFileHeader(reader) {
  if (reader.byte() !== 0xD6 || reader.byte() !== 0xC3 || reader.byte() !== 0xC4) {
    throw patchError('missing VCDIFF magic.');
  }
  if (reader.byte() !== 0) throw patchError('unsupported VCDIFF version.');
  const indicator = reader.byte();
  if (indicator & 0x01) throw patchError('secondary compression is not supported. Re-create the patch without it.');
  if (indicator & 0x02) throw patchError('custom code tables are not supported.');
  if (indicator & 0x04) reader.take(reader.varint());
}

function readWindowHeader(reader) {
  const indicator = reader.byte();
  if ((indicator & (VCD_SOURCE | VCD_TARGET)) === (VCD_SOURCE | VCD_TARGET)) {
    throw patchError('window uses both source and target segments.');
  }
  let segmentSize = 0, segmentPosition = 0;
  if (indicator & (VCD_SOURCE | VCD_TARGET)) {
    segmentSize = reader.varint();
    segmentPosition = reader.varint();
  }
  const deltaLength = reader.varint();
  const deltaStart = reader.pos;
  const deltaEnd = deltaStart + deltaLength;
  if (deltaEnd > reader.end) throw patchError('window extends past end of patch.');
  const targetLength = reader.varint();
  if (reader.byte() !== 0) throw patchError('compressed sections are not supported.');
  const dataLength = reader.varint();
  const instLength = reader.varint();
  const addrLength = reader.varint();
  const checksum = indicator & VCD_ADLER32
    ? ((reader.byte() << 24) | (reader.byte() << 16) | (reader.byte() << 8) | reader.byte()) >>> 0
    : null;
  if (reader.pos + dataLength + instLength + addrLength !== deltaEnd) {
    throw patchError('window section lengths do not match.');
  }
  return { indicator, segmentSize, segmentPosition, targetLength, dataLength, instLength, addrLength, checksum, deltaEnd };
}

export function applyVcdiff(source, patch, onProgress = () => {}) {
  const scan = new Reader(patch);
  readFileHeader(scan);
  const bodyStart = scan.pos;
  let total = 0;
  while (scan.pos < scan.end) {
    const header = readWindowHeader(scan);
    total += header.targetLength;
    scan.pos = header.deltaEnd;
  }
  if (!Number.isSafeInteger(total) || total > 0x7FFFFFFF) throw patchError('target is too large.');

  const out = new Uint8Array(total);
  const near = new Float64Array(NEAR_SIZE);
  const same = new Float64Array(SAME_SIZE * 256);
  const reader = new Reader(patch, bodyStart);
  let written = 0;

  while (reader.pos < reader.end) {
    const w = readWindowHeader(reader);
    const data = reader.take(w.dataLength);
    const inst = new Reader(reader.take(w.instLength));
    const addr = new Reader(reader.take(w.addrLength));

    let segment;
    if (w.indicator & VCD_SOURCE) {
      if (w.segmentPosition + w.segmentSize > source.length) {
        throw patchError('source segment is outside the source file. The source file is not the one this patch was made for.');
      }
      segment = source.subarray(w.segmentPosition, w.segmentPosition + w.segmentSize);
    } else if (w.indicator & VCD_TARGET) {
      if (w.segmentPosition + w.segmentSize > written) throw patchError('target segment is outside decoded data.');
      segment = out.subarray(w.segmentPosition, w.segmentPosition + w.segmentSize);
    } else {
      segment = out.subarray(0, 0);
    }
    const segmentSize = w.segmentSize;
    const windowStart = written;
    const windowEnd = windowStart + w.targetLength;
    let pos = windowStart, dataPos = 0;
    near.fill(0);
    same.fill(0);
    let nearSlot = 0;

    while (inst.pos < inst.end) {
      const row = inst.byte() * 6;
      for (let half = 0; half < 6; half += 3) {
        const type = CODE_TABLE[row + half];
        if (type === NOOP) continue;
        let size = CODE_TABLE[row + half + 1];
        if (size === 0) size = inst.varint();
        if (pos + size > windowEnd) throw patchError('instruction overflows target window.');

        if (type === ADD) {
          if (dataPos + size > data.length) throw patchError('ADD past end of data section.');
          out.set(data.subarray(dataPos, dataPos + size), pos);
          dataPos += size;
        } else if (type === RUN) {
          if (dataPos >= data.length) throw patchError('RUN past end of data section.');
          out.fill(data[dataPos++], pos, pos + size);
        } else {
          const mode = CODE_TABLE[row + half + 2];
          const here = segmentSize + (pos - windowStart);
          let address;
          if (mode === 0) address = addr.varint();
          else if (mode === 1) address = here - addr.varint();
          else if (mode < 2 + NEAR_SIZE) address = near[mode - 2] + addr.varint();
          else address = same[(mode - 2 - NEAR_SIZE) * 256 + addr.byte()];
          if (address < 0 || address >= here) throw patchError('COPY address out of range.');
          near[nearSlot] = address;
          nearSlot = (nearSlot + 1) % NEAR_SIZE;
          same[address % (SAME_SIZE * 256)] = address;

          let remaining = size, target = pos;
          if (address < segmentSize) {
            const count = Math.min(remaining, segmentSize - address);
            out.set(segment.subarray(address, address + count), target);
            target += count;
            remaining -= count;
            address += count;
          }
          for (let from = windowStart + address - segmentSize; remaining > 0; remaining--) {
            out[target++] = out[from++];
          }
        }
        pos += size;
      }
    }

    if (pos !== windowEnd) throw patchError('window produced the wrong number of bytes.');
    if (dataPos !== data.length || addr.pos !== addr.end) throw patchError('window has unused data.');
    if (w.checksum !== null && adler32(out.subarray(windowStart, windowEnd)) !== w.checksum) {
      throw new Error('xdelta checksum mismatch. The source file is not the one this patch was made for.');
    }
    written = windowEnd;
    onProgress(written, total);
  }
  return out;
}
