import { createWriteStream, type WriteStream } from 'fs';
import { mkdir } from 'fs/promises';
import { dirname } from 'path';

export const ACTIVE_JOB_RETAIN_BYTES = 262_144;
export const SETTLED_JOB_RETAIN_BYTES = 16_384;

function utf8ExpectedLength(leadByte: number): number {
  if ((leadByte & 0x80) === 0) return 1;
  if ((leadByte & 0xe0) === 0xc0) return 2;
  if ((leadByte & 0xf0) === 0xe0) return 3;
  if ((leadByte & 0xf8) === 0xf0) return 4;
  return 1;
}

function advancePastUtf8Continuation(buf: Buffer, start: number): number {
  let idx = start;
  const limit = Math.min(buf.length, start + 3);
  while (idx < limit && (buf[idx]! & 0xc0) === 0x80) {
    idx++;
  }
  return idx;
}

function trimIncompleteUtf8Tail(buf: Buffer): number {
  if (buf.length === 0) return 0;
  const maxBack = Math.min(buf.length, 4);
  for (let back = 1; back <= maxBack; back++) {
    const pos = buf.length - back;
    const byte = buf[pos]!;
    if ((byte & 0xc0) !== 0x80) {
      const expected = utf8ExpectedLength(byte);
      if (expected > back) return pos;
      return buf.length;
    }
  }
  return buf.length;
}

export interface RingReadSlice {
  readonly text: string;
  readonly droppedBytes: number;
  readonly unreadBytes: number;
}

export class Utf8RingBuffer {
  private buffer: Buffer = Buffer.alloc(0);
  private baseOffset = 0;
  private total = 0;
  private readCursor = 0;
  private capBytes: number;
  private settled = false;
  private disposed = false;
  private spillStream: WriteStream | null = null;
  private spillInitializing: Promise<void> | null = null;
  private pendingSpill: Buffer[] = [];
  private spilled = false;

  constructor(
    private readonly spillTargetPath?: string,
    retainBytes: number = ACTIVE_JOB_RETAIN_BYTES,
    private readonly settledRetainBytes: number = SETTLED_JOB_RETAIN_BYTES
  ) {
    this.capBytes = retainBytes;
  }

  get totalBytes(): number {
    return this.total;
  }

  get unreadBytes(): number {
    return Math.max(0, this.total - Math.max(this.readCursor, this.baseOffset));
  }

  get overflowLogPath(): string | undefined {
    return this.spilled ? this.spillTargetPath : undefined;
  }

  append(chunk: Buffer): void {
    if (chunk.length === 0) return;
    const willOverflow = this.buffer.length + chunk.length > this.capBytes;
    if ((willOverflow || this.spilled) && this.spillTargetPath) {
      if (!this.spilled) {
        this.spilled = true;
        if (this.buffer.length > 0) this.enqueueSpill(this.buffer);
      }
      this.enqueueSpill(chunk);
    }

    this.buffer = this.buffer.length === 0 ? Buffer.from(chunk) : Buffer.concat([this.buffer, chunk]);
    this.total += chunk.length;
    this.enforceCap(this.capBytes);
  }

  readUnread(maxBytes = 65_536): RingReadSlice {
    const startOffset = Math.max(this.readCursor, this.baseOffset);
    const droppedBytes = Math.max(0, this.baseOffset - this.readCursor);
    const relStart = startOffset - this.baseOffset;
    if (relStart >= this.buffer.length) {
      this.readCursor = this.total;
      return { text: '', droppedBytes, unreadBytes: 0 };
    }

    const rawEnd = Math.min(this.buffer.length, relStart + maxBytes);
    let slice = this.buffer.subarray(relStart, rawEnd);
    const atStreamEnd = rawEnd === this.buffer.length && this.settled;
    if (!atStreamEnd) {
      const safeLen = trimIncompleteUtf8Tail(slice);
      slice = slice.subarray(0, safeLen);
    }

    this.readCursor = startOffset + slice.length;
    return {
      text: slice.toString('utf8'),
      droppedBytes,
      unreadBytes: this.unreadBytes,
    };
  }

  tailText(maxBytes = 8_192): string {
    if (this.buffer.length === 0) return '';
    if (this.buffer.length <= maxBytes) return this.buffer.toString('utf8');
    const rawStart = this.buffer.length - maxBytes;
    const alignedStart = advancePastUtf8Continuation(this.buffer, rawStart);
    return this.buffer.subarray(alignedStart).toString('utf8');
  }

  compactOnSettle(): void {
    this.settled = true;
    this.capBytes = this.settledRetainBytes;
    this.enforceCap(this.settledRetainBytes);
    this.closeSpill();
  }

  closeSpill(): void {
    if (this.spillStream) {
      this.spillStream.end();
      this.spillStream = null;
    }
  }

  destroySpill(): void {
    this.disposed = true;
    this.settled = true;
    this.pendingSpill = [];
    if (this.spillStream) {
      this.spillStream.destroy();
      this.spillStream = null;
    }
  }

  private enforceCap(cap: number): void {
    if (this.buffer.length <= cap) return;
    const excess = this.buffer.length - cap;
    const alignedDrop = advancePastUtf8Continuation(this.buffer, excess);
    this.buffer = Buffer.from(this.buffer.subarray(alignedDrop));
    this.baseOffset += alignedDrop;
  }

  private enqueueSpill(chunk: Buffer): void {
    if (!this.spillTargetPath || this.disposed) return;
    if (this.spillStream) {
      this.spillStream.write(chunk);
      return;
    }
    this.pendingSpill.push(Buffer.from(chunk));
    if (!this.spillInitializing) {
      const target = this.spillTargetPath;
      this.spillInitializing = mkdir(dirname(target), { recursive: true })
        .then(() => {
          if (this.disposed || (this.settled && this.pendingSpill.length === 0)) return;
          const stream = createWriteStream(target, { flags: 'a' });
          stream.on('error', () => undefined);
          for (const buf of this.pendingSpill) stream.write(buf);
          this.pendingSpill = [];
          if (this.settled) {
            stream.end();
          } else {
            this.spillStream = stream;
          }
        })
        .catch(() => {
          this.pendingSpill = [];
        });
    }
  }
}
