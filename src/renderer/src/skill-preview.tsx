import { useText } from "./text";
import { createElement, type ReactNode } from 'react';

function inline(text: string): ReactNode[] {
  return text.split(/(`[^`]+`|\*\*[^*]+\*\*|\*[^*]+\*)/).map((part, index) => {
    if (index % 2 === 0) return part;
    if (part.startsWith('`')) return <code key={index}>{part.slice(1, -1)}</code>;
    if (part.startsWith('**')) return <strong key={index}>{part.slice(2, -2)}</strong>;
    return <em key={index}>{part.slice(1, -1)}</em>;
  });
}

export function SkillPreview({ text, markdown }: { text: string; markdown: boolean }) {
  const t = useText();
  if (!markdown) return <pre>{text}</pre>;
  const lines = text.replace(/^\uFEFF?---[ \t]*\r?\n[\s\S]*?\r?\n---[ \t]*(?:\r?\n|$)/, '').split(/\r?\n/);
  const blocks: ReactNode[] = [];
  const listItem = /^\s*(?:([-*+])|(\d+)\.)\s+(.+)$/;
  // shortcut: Render common Skill Markdown as text and elements. Add a Markdown parser when richer formatting is required.
  for (let i = 0; i < lines.length;) {
    const key = i;
    const line = lines[i++];
    if (!line.trim()) continue;
    const fence = line.match(/^\s*(`{3,}|~{3,})/);
    const heading = line.match(/^(#{1,6})\s+(.+)$/);
    const item = line.match(listItem);
    if (fence) {
      const code: string[] = [];
      while (i < lines.length && !lines[i].trim().startsWith(fence[1])) code.push(lines[i++]);
      if (i < lines.length) i++;
      blocks.push(<pre key={key}><code>{code.join('\n')}</code></pre>);
    } else if (heading) {
      blocks.push(createElement(`h${Math.min(6, heading[1].length + 2)}`, { key }, inline(heading[2])));
    } else if (item) {
      const items = [item[3]];
      for (let next = lines[i]?.match(listItem); next && Boolean(next[2]) === Boolean(item[2]); next = lines[++i]?.match(listItem)) items.push(next[3]);
      const entries = items.map((content, index) => <li key={index}>{inline(content)}</li>);
      blocks.push(item[2] ? <ol key={key} start={Number(item[2])}>{entries}</ol> : <ul key={key}>{entries}</ul>);
    } else {
      blocks.push(<p key={key}>{inline(line)}</p>);
    }
  }
  return <div className="m-skill-markdown">{blocks.length ? blocks : <p>{t("正文为空。")}</p>}</div>;
}
