// SQLite 存储层：图的元数据 + 源码。用 node:sqlite（Node 内置，无原生依赖，
// 单文件 exe 里也能跑）。

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export interface Diagram {
  id: number;
  name: string;
  description: string;
  tags: string[];
  source: string;
  theme: string | null;
  created_at: string;
  updated_at: string;
}

export interface DiagramInput {
  name?: string;
  description?: string;
  tags?: string[];
  source?: string;
  theme?: string | null;
}

export interface ListOptions {
  q?: string;
  tag?: string;
  includeSource?: boolean;
}

interface Row {
  id: number;
  name: string;
  description: string;
  tags: string;
  source: string;
  theme: string | null;
  created_at: string;
  updated_at: string;
}

export class DiagramStore {
  private db: any;

  private constructor(db: any) {
    this.db = db;
  }

  /** 打开（或创建）数据库。动态加载 node:sqlite 并先装好实验性警告过滤。 */
  static async open(dbPath: string): Promise<DiagramStore> {
    mkdirSync(dirname(dbPath), { recursive: true });
    const sqlite = await import('node:sqlite');
    const db = new sqlite.DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE IF NOT EXISTS diagrams (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        name        TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        tags        TEXT NOT NULL DEFAULT '[]',
        source      TEXT NOT NULL DEFAULT '',
        theme       TEXT,
        created_at  TEXT NOT NULL,
        updated_at  TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_diagrams_name ON diagrams(name);
      CREATE INDEX IF NOT EXISTS idx_diagrams_updated ON diagrams(updated_at DESC);
    `);
    // WAL + busy_timeout：serve 和 mcp 可能是两个进程共用同一个库，
    // 并发读写（人和 AI 协作）需要它们不互相锁死
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA busy_timeout = 5000;');
    return new DiagramStore(db);
  }

  private toDiagram(r: Row): Diagram {
    return {
      id: r.id,
      name: r.name,
      description: r.description,
      tags: parseTags(r.tags),
      source: r.source,
      theme: r.theme,
      created_at: r.created_at,
      updated_at: r.updated_at,
    };
  }

  list(opts: ListOptions = {}): Diagram[] {
    const where: string[] = [];
    const args: any[] = [];
    if (opts.q) {
      where.push('(name LIKE ? OR description LIKE ? OR source LIKE ?)');
      const like = `%${opts.q}%`;
      args.push(like, like, like);
    }
    if (opts.tag) {
      where.push('tags LIKE ?');
      args.push(`%"${opts.tag}"%`);
    }
    const sql =
      `SELECT * FROM diagrams ${where.length ? 'WHERE ' + where.join(' AND ') : ''}` +
      ` ORDER BY updated_at DESC, id DESC`;
    const rows = this.db.prepare(sql).all(...args) as Row[];
    return rows.map((r) =>
      opts.includeSource
        ? this.toDiagram(r)
        : ({ ...this.toDiagram(r), source: undefined } as Diagram)
    );
  }

  get(id: number): Diagram | null {
    const row = this.db.prepare('SELECT * FROM diagrams WHERE id = ?').get(id) as Row | undefined;
    return row ? this.toDiagram(row) : null;
  }

  create(input: DiagramInput): Diagram {
    const now = new Date().toISOString();
    const name = (input.name ?? '').trim() || `图 ${now.slice(0, 16).replace('T', ' ')}`;
    const tags = JSON.stringify(input.tags ?? []);
    const result = this.db
      .prepare(
        `INSERT INTO diagrams (name, description, tags, source, theme, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(name, input.description ?? '', tags, input.source ?? '', input.theme ?? null, now, now);
    const id = Number(result.lastInsertRowid);
    return this.get(id)!;
  }

  update(id: number, patch: DiagramInput): Diagram | null {
    const existing = this.get(id);
    if (!existing) return null;
    const next: Record<string, unknown> = { ...patch };
    if (next.name !== undefined) next.name = String(next.name ?? '').trim() || existing.name;
    if (next.tags !== undefined) next.tags = next.tags ?? [];
    if (next.theme !== undefined) next.theme = next.theme ?? null;

    const sets: string[] = [];
    const args: any[] = [];
    for (const key of ['name', 'description', 'tags', 'source', 'theme'] as const) {
      const val = next[key];
      if (val !== undefined) {
        sets.push(`${key} = ?`);
        args.push(key === 'tags' ? JSON.stringify(val as string[]) : val);
      }
    }
    if (sets.length === 0) return existing;
    sets.push('updated_at = ?');
    args.push(new Date().toISOString());
    args.push(id);
    this.db.prepare(`UPDATE diagrams SET ${sets.join(', ')} WHERE id = ?`).run(...args);
    return this.get(id);
  }

  delete(id: number): boolean {
    const result = this.db.prepare('DELETE FROM diagrams WHERE id = ?').run(id);
    return Number(result.changes) > 0;
  }
}

function parseTags(raw: string): string[] {
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.map(String) : [];
  } catch {
    return [];
  }
}
