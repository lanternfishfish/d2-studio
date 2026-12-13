// SQLite 存储层：图库 = 文件系统，**文件名（name）就是公开的唯一标识**。
// 数据库内部保留自增 id 作为物理主键（供外键/排序用），但所有对外接口
// （REST / MCP / CLI / 导出 URL）都用 name。name 有唯一索引，老数据自动迁移。

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export interface Diagram {
  name: string;
  description: string;
  tags: string[];
  source: string;
  theme: string | null;
  created_at: string;
  updated_at: string;
}

export interface DiagramInput {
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

/** 文件名合法性：非空、无路径分隔符、不是 . / ..、去掉首尾空格、长度受限。 */
export function isValidName(name: unknown): name is string {
  if (typeof name !== 'string') return false;
  const n = name.trim();
  if (!n) return false;
  if (n.length > 120) return false;
  if (n === '.' || n === '..') return false;
  if (/[/\\]/.test(n)) return false;
  if (/[\u0000-\u001f\u007f]/.test(n)) return false;
  return true;
}

export function normalizeName(name: unknown): string | null {
  if (!isValidName(name)) return null;
  return (name as string).trim();
}

export class DiagramStore {
  private db: any;

  private constructor(db: any) {
    this.db = db;
  }

  /** 打开（或创建）数据库。动态加载 node:sqlite 并先装好实验性警告过滤。 */
  static async open(dbPath: string): Promise<DiagramStore> {
    mkdirSync(dirname(dbPath), { recursive: true });
    // node:sqlite 是实验性模块，加载时会有 ExperimentalWarning；
    // 动态 import 之前装上过滤，把它滤掉（其它警告照常输出）
    process.removeAllListeners('warning');
    process.on('warning', (w: any) => {
      if (w?.name !== 'ExperimentalWarning') console.warn(w);
    });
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
      CREATE INDEX IF NOT EXISTS idx_diagrams_updated ON diagrams(updated_at DESC);
    `);
    // name 唯一索引（老库可能已有重复名，建不上就靠代码层检查兜底）
    try {
      db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_diagrams_name ON diagrams(name);');
    } catch {
      /* 已有重复名：放弃索引，写入时用代码检查 */
    }
    // WAL + busy_timeout：serve 和 mcp 可能是两个进程共用同一个库
    db.exec('PRAGMA journal_mode = WAL;');
    db.exec('PRAGMA busy_timeout = 5000;');
    return new DiagramStore(db);
  }

  private toDiagram(r: Row): Diagram {
    return {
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
      opts.includeSource ? this.toDiagram(r) : omitSource(this.toDiagram(r))
    );
  }

  get(name: string): Diagram | null {
    const row = this.db.prepare('SELECT * FROM diagrams WHERE name = ?').get(name) as Row | undefined;
    return row ? this.toDiagram(row) : null;
  }

  exists(name: string): boolean {
    return this.db.prepare('SELECT 1 FROM diagrams WHERE name = ?').get(name) !== undefined;
  }

  /** 新建文件。重名返回 null（由调用方返回 409）。 */
  create(name: string, input: DiagramInput): Diagram | null {
    const n = normalizeName(name);
    if (!n) return null;
    if (this.exists(n)) return null;
    const now = new Date().toISOString();
    const tags = JSON.stringify(input.tags ?? []);
    this.db
      .prepare(
        `INSERT INTO diagrams (name, description, tags, source, theme, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(n, input.description ?? '', tags, input.source ?? '', input.theme ?? null, now, now);
    return this.get(n);
  }

  /** 更新文件内容/元数据。body 里的 name 表示「改名」（目标已存在返回 null）。 */
  update(name: string, patch: DiagramInput & { name?: string }): Diagram | null {
    const existing = this.get(name);
    if (!existing) return null;

    let target = name;
    if (patch.name !== undefined) {
      const n = normalizeName(patch.name);
      if (!n || n === name) {
        if (n === name) patch = { ...patch, name: undefined };
        else return null;
      } else {
        if (this.exists(n)) return null; // 目标名已被占用
        target = n;
      }
    }

    const sets: string[] = [];
    const args: any[] = [];
    for (const key of ['name', 'description', 'tags', 'source', 'theme'] as const) {
      let val = patch[key];
      if (val === undefined) continue;
      if (key === 'name') val = target;
      if (key === 'tags') val = JSON.stringify(val as string[]);
      if (key === 'theme' && val === null) val = null;
      sets.push(`${key} = ?`);
      args.push(val);
    }
    if (!sets.length) return existing;
    sets.push('updated_at = ?');
    args.push(new Date().toISOString());
    args.push(name);
    this.db.prepare(`UPDATE diagrams SET ${sets.join(', ')} WHERE name = ?`).run(...args);
    return this.get(target);
  }

  delete(name: string): boolean {
    const result = this.db.prepare('DELETE FROM diagrams WHERE name = ?').run(name);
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

function omitSource(d: Diagram): Diagram {
  return { ...d, source: undefined as any };
}
