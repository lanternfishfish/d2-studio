// D2 编译错误解析。引擎抛出的错误信息可能是 JSON 数组（带 range），
// 也可能是纯文本（见 AGENTS.md 坑 5），这里统一解析成结构化列表。

export interface D2CompileIssue {
  range?: string;
  errmsg: string;
}

/** 引擎层错误：message 是可读文本，detail 保留原始错误对象（可能带 range）。 */
export class D2Error extends Error {
  constructor(
    message: string,
    public readonly detail: unknown = null
  ) {
    super(message);
    this.name = 'D2Error';
  }
}

export function parseD2Errors(message: string): D2CompileIssue[] {
  const trimmed = (message ?? '').trim();
  if (!trimmed) return [{ errmsg: '未知编译错误' }];
  if (trimmed.startsWith('[')) {
    try {
      const arr = JSON.parse(trimmed);
      if (Array.isArray(arr)) {
        return arr.map((item: any) => ({
          range: typeof item?.range === 'string' ? item.range : undefined,
          errmsg: String(item?.errmsg ?? item ?? ''),
        }));
      }
    } catch {
      // 不是合法 JSON，按纯文本处理
    }
  }
  return [{ errmsg: trimmed }];
}
