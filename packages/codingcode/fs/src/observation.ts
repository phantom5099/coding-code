import { createHash } from 'crypto';
import { Context, Layer } from 'effect';
import { normalizePath } from '@codingcode/util';

export function sha256Hex(content: Buffer | string): string {
  return createHash('sha256').update(content).digest('hex');
}

export interface FileObservationShape {
  record(sessionId: string, filePath: string, sha256: string): void;
  get(sessionId: string, filePath: string): string | undefined;
  forget(sessionId: string, filePath: string): void;
  disposeSession(sessionId: string): void;
}

export class FileObservationService extends Context.Tag('FileObservation')<
  FileObservationService,
  FileObservationShape
>() {}

export function createFileObservationStore(): FileObservationShape {
  const bySession = new Map<string, Map<string, string>>();

  const sessionMap = (sessionId: string): Map<string, string> => {
    let map = bySession.get(sessionId);
    if (!map) {
      map = new Map();
      bySession.set(sessionId, map);
    }
    return map;
  };

  return {
    record: (sessionId, filePath, sha256) => {
      if (!sessionId) return;
      sessionMap(sessionId).set(normalizePath(filePath), sha256);
    },
    get: (sessionId, filePath) => {
      if (!sessionId) return undefined;
      return bySession.get(sessionId)?.get(normalizePath(filePath));
    },
    forget: (sessionId, filePath) => {
      if (!sessionId) return;
      bySession.get(sessionId)?.delete(normalizePath(filePath));
    },
    disposeSession: (sessionId) => {
      bySession.delete(sessionId);
    },
  };
}

export const FileObservationLayer = Layer.sync(FileObservationService, () =>
  createFileObservationStore()
);
