import React from 'react';

type Block =
  | { kind: 'p'; lines: string[] }
  | { kind: 'code'; lines: string[] }
  | { kind: 'h'; level: number; text: string }
  | { kind: 'list'; ordered: boolean; items: string[] };

const INLINE_RE = /(`[^`]+`|\*\*[^*]+\*\*)/g;
const isCode = (t: string) => t.length > 2 && t.startsWith('`') && t.endsWith('`');
const isBold = (t: string) => t.length > 4 && t.startsWith('**') && t.endsWith('**');

/** 行内格式：`code` 与 **加粗**；只产出 React 节点、绝不拼接 HTML，天然防 XSS */
function inline(text: string, prefix: string): React.ReactNode[] {
  return text.split(INLINE_RE).filter(Boolean).map((part, i) => {
    const key = `${prefix}-${i}`;
    if (isCode(part)) return <code key={key} className="md-inline-code">{part.slice(1, -1)}</code>;
    if (isBold(part)) return <strong key={key}>{part.slice(2, -2)}</strong>;
    return <React.Fragment key={key}>{part}</React.Fragment>;
  });
}

function parseBlocks(raw: string): Block[] {
  const blocks: Block[] = [];
  const lines = raw.replace(/\r\n?/g, '\n').split('\n');
  let para: string[] = [];
  let list: { ordered: boolean; items: string[] } | null = null;
  const flushPara = () => { if (para.length > 0) blocks.push({ kind: 'p', lines: para }); para = []; };
  const flushList = () => { if (list) blocks.push({ kind: 'list', ordered: list.ordered, items: list.items }); list = null; };

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] ?? '';
    const fence = line.match(/^```(\w*)\s*$/);
    if (fence) {
      flushPara(); flushList();
      const code: string[] = [];
      while (++i < lines.length && !/^```\s*$/.test(lines[i] ?? '')) code.push(lines[i] ?? '');
      blocks.push({ kind: 'code', lines: code });
      continue;
    }
    const heading = line.match(/^(#{1,3})\s+(.+?)\s*$/);
    if (heading) {
      flushPara(); flushList();
      blocks.push({ kind: 'h', level: heading[1]!.length, text: heading[2]! });
      continue;
    }
    const ul = line.match(/^\s*[-*+]\s+(.+)$/);
    const ol = line.match(/^\s*\d+[.)]\s+(.+)$/);
    if (ul || ol) {
      flushPara();
      const ordered = Boolean(ol);
      const next: { ordered: boolean; items: string[] } =
        list && list.ordered === ordered ? list : { ordered, items: [] };
      if (next !== list) { flushList(); list = next; }
      next.items.push((ol ?? ul)![1]!);
      continue;
    }
    if (!line.trim()) { flushPara(); flushList(); continue; }
    flushList();
    para.push(line);
  }
  flushPara(); flushList();
  return blocks;
}

/** 零依赖、XSS 安全的轻量 Markdown 渲染：标题 / 代码块 / 列表 / 行内代码 / 加粗 */
export function SimpleMarkdown({ text }: { text: string }): React.ReactElement {
  const blocks = parseBlocks(text);
  return (
    <div className="md">
      {blocks.map((b, bi) => {
        if (b.kind === 'code') {
          return <pre key={bi} className="md-code"><code>{b.lines.join('\n')}</code></pre>;
        }
        if (b.kind === 'h') {
          const content = inline(b.text, `hb${bi}`);
          if (b.level === 1) return <h1 key={bi} className="md-heading md-h1">{content}</h1>;
          if (b.level === 2) return <h2 key={bi} className="md-heading md-h2">{content}</h2>;
          return <h3 key={bi} className="md-heading md-h3">{content}</h3>;
        }
        if (b.kind === 'list') {
          const items = b.items.map((it, ii) => <li key={ii}>{inline(it, `li${bi}-${ii}`)}</li>);
          return b.ordered
            ? <ol key={bi} className="md-list">{items}</ol>
            : <ul key={bi} className="md-list">{items}</ul>;
        }
        return (
          <p key={bi} className="md-p">
            {b.lines.map((line, li) => (
              <React.Fragment key={li}>
                {li > 0 && <br />}
                {inline(line, `pl${bi}-${li}`)}
              </React.Fragment>
            ))}
          </p>
        );
      })}
    </div>
  );
}
