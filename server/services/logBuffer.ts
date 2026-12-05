import type { LogEntry, LogLevel } from '../../shared/types.js';

export class LogBuffer {
  private readonly entries: LogEntry[] = [];
  private nextId = 1;
  private readonly maxEntries: number;

  constructor(maxEntries = 500) {
    this.maxEntries = Math.max(10, maxEntries);
  }

  add(level: LogLevel, source: string, message: string, detail?: string): LogEntry {
    const entry: LogEntry = {
      id: this.nextId++,
      timestamp: new Date().toISOString(),
      level,
      source,
      message,
      ...(detail ? { detail } : {}),
    };

    this.entries.push(entry);
    if (this.entries.length > this.maxEntries) {
      this.entries.splice(0, this.entries.length - this.maxEntries);
    }

    const prefix = `[PlexBrainz:${source}]`;
    if (level === 'error') {
      console.error(prefix, message, detail ? `\n${detail}` : '');
    } else if (level === 'warn') {
      console.warn(prefix, message);
    } else {
      console.log(prefix, message);
    }

    return entry;
  }

  info(source: string, message: string, detail?: string): LogEntry {
    return this.add('info', source, message, detail);
  }

  warn(source: string, message: string, detail?: string): LogEntry {
    return this.add('warn', source, message, detail);
  }

  error(source: string, message: string, err?: unknown): LogEntry {
    const detail =
      err instanceof Error ? err.stack || err.message : err !== undefined ? String(err) : undefined;
    return this.add('error', source, message, detail);
  }

  getEntries(limit = 200): LogEntry[] {
    const safeLimit = Math.max(1, Math.min(limit, this.maxEntries));
    if (this.entries.length <= safeLimit) {
      return [...this.entries];
    }
    return this.entries.slice(this.entries.length - safeLimit);
  }

  clear(): void {
    this.entries.length = 0;
  }
}
