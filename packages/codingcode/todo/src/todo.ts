import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Layer, Effect } from 'effect';
import { projectSessionsDir } from '@codingcode/session';
import { TodoService } from './port.js';
import type { TodoItem } from './types.js';

function todoFilePath(cwd: string, sessionId: string): string {
  return join(projectSessionsDir(cwd), `${sessionId}.todo.json`);
}

function readPersistedTodo(cwd: string, sessionId: string): TodoItem[] | undefined {
  const file = todoFilePath(cwd, sessionId);
  if (!existsSync(file)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(file, 'utf-8')) as unknown;
    return Array.isArray(parsed) ? (parsed as TodoItem[]) : undefined;
  } catch {
    return undefined;
  }
}

function writePersistedTodo(cwd: string, sessionId: string, plan: TodoItem[]): void {
  const file = todoFilePath(cwd, sessionId);
  const dir = dirname(file);
  mkdirSync(dir, { recursive: true });
  const tmp = `${file}.${randomUUID()}.tmp`;
  writeFileSync(tmp, JSON.stringify(plan), 'utf-8');
  renameSync(tmp, file);
}

export const TodoLayer = Layer.effect(
  TodoService,
  Effect.sync(() => {
    const store = new Map<string, TodoItem[]>();
    return {
      read: (sessionId: string, cwd?: string) => {
        const mem = store.get(sessionId);
        if (mem !== undefined) return mem;
        if (cwd) {
          const disk = readPersistedTodo(cwd, sessionId);
          if (disk) {
            store.set(sessionId, disk);
            return disk;
          }
        }
        return [];
      },
      write: (sessionId: string, plan: TodoItem[], cwd?: string) => {
        store.set(sessionId, plan);
        if (cwd) {
          try {
            writePersistedTodo(cwd, sessionId, plan);
          } catch {
            // Ignore transient disk write errors in non-writable virtual test roots.
          }
        }
      },
      dispose: (sessionId: string, cwd?: string) =>
        Effect.sync(() => {
          store.delete(sessionId);
          if (cwd) {
            try {
              rmSync(todoFilePath(cwd, sessionId), { force: true });
            } catch {
              // Ignore missing file on cleanup.
            }
          }
        }),
    };
  })
);
