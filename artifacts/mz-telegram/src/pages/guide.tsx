import { Link } from 'wouter';
import { ArrowLeft, BookOpen, Download, X } from 'lucide-react';
import { Logo } from '@/components/mz-ui';
import guideMarkdown from '../../docs/README-ar.md?raw';

type Block =
  | { kind: 'heading'; level: number; text: string }
  | { kind: 'paragraph'; text: string }
  | { kind: 'list'; ordered: boolean; items: string[] }
  | { kind: 'code'; text: string }
  | { kind: 'quote'; text: string }
  | { kind: 'rule' };

function parseMarkdown(markdown: string): Block[] {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const blocks: Block[] = [];
  let index = 0;

  while (index < lines.length) {
    const line = lines[index]!.trim();
    if (!line) {
      index += 1;
      continue;
    }

    if (line.startsWith('```')) {
      const code: string[] = [];
      index += 1;
      while (index < lines.length && !lines[index]!.trim().startsWith('```')) {
        code.push(lines[index]!);
        index += 1;
      }
      if (index < lines.length) index += 1;
      blocks.push({ kind: 'code', text: code.join('\n') });
      continue;
    }

    const heading = line.match(/^(#{1,3})\s+(.+)$/);
    if (heading) {
      blocks.push({ kind: 'heading', level: heading[1]!.length, text: heading[2]! });
      index += 1;
      continue;
    }

    if (/^---+$/.test(line)) {
      blocks.push({ kind: 'rule' });
      index += 1;
      continue;
    }

    if (line.startsWith('>')) {
      blocks.push({ kind: 'quote', text: line.replace(/^>\s?/, '') });
      index += 1;
      continue;
    }

    const listMarker = line.match(/^([-*]|\d+\.)\s+/);
    if (listMarker) {
      const ordered = /^\d/.test(listMarker[1]!);
      const items: string[] = [];
      while (index < lines.length) {
        const item = lines[index]!.trim().match(/^([-*]|\d+\.)\s+(.+)$/);
        if (!item || /^\d/.test(item[1]!) !== ordered) break;
        items.push(item[2]!);
        index += 1;
      }
      blocks.push({ kind: 'list', ordered, items });
      continue;
    }

    const paragraph: string[] = [line];
    index += 1;
    while (index < lines.length && lines[index]!.trim() && !/^(#{1,3}\s|```|>|[-*]\s|\d+\.\s|---+$)/.test(lines[index]!.trim())) {
      paragraph.push(lines[index]!.trim());
      index += 1;
    }
    blocks.push({ kind: 'paragraph', text: paragraph.join(' ') });
  }

  return blocks;
}

function InlineText({ text }: { text: string }) {
  const tokenPattern = /(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\(https?:\/\/[^)\s]+\)|https?:\/\/[^\s)]+)/g;
  const parts = text.split(tokenPattern).filter(Boolean);
  return <>{parts.map((part, index) => {
    const link = part.match(/^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/);
    if (link) return <a key={index} href={link[2]} target="_blank" rel="noreferrer" className="text-gold underline underline-offset-4">{link[1]}</a>;
    if (/^https?:\/\//.test(part)) return <a key={index} href={part} target="_blank" rel="noreferrer" className="break-all text-gold underline underline-offset-4">{part}</a>;
    if (part.startsWith('**') && part.endsWith('**')) return <strong key={index}>{part.slice(2, -2)}</strong>;
    if (part.startsWith('`') && part.endsWith('`')) return <code key={index} dir="ltr" className="rounded bg-muted px-1.5 py-0.5 text-[0.9em]">{part.slice(1, -1)}</code>;
    return <span key={index}>{part}</span>;
  })}</>;
}

function GuideContent() {
  const blocks = parseMarkdown(guideMarkdown);

  return <div className="space-y-4">
    {blocks.map((block, index) => {
      if (block.kind === 'heading') {
        const className = block.level === 1
          ? 'border-b border-border pb-4 text-3xl font-extrabold'
          : block.level === 2
            ? 'mt-9 text-xl font-bold text-gold'
            : 'mt-5 text-lg font-bold';
        if (block.level === 1) return <h1 key={index} className={className}><InlineText text={block.text} /></h1>;
        if (block.level === 2) return <h2 key={index} className={className}><InlineText text={block.text} /></h2>;
        return <h3 key={index} className={className}><InlineText text={block.text} /></h3>;
      }
      if (block.kind === 'paragraph') return <p key={index} className="leading-8 text-foreground/90"><InlineText text={block.text} /></p>;
      if (block.kind === 'quote') return <blockquote key={index} className="border-e-2 border-gold bg-gold/5 px-4 py-3 leading-7 text-muted-foreground"><InlineText text={block.text} /></blockquote>;
      if (block.kind === 'rule') return <hr key={index} className="my-6 border-border" />;
      if (block.kind === 'code') return <pre key={index} dir="ltr" className="overflow-x-auto rounded-md border border-border bg-background p-4 text-left text-sm leading-6"><code>{block.text}</code></pre>;
      const List = block.ordered ? 'ol' : 'ul';
      return <List key={index} className={`${block.ordered ? 'list-decimal' : 'list-disc'} space-y-2 pe-6 leading-7 text-foreground/90`}>
        {block.items.map((item, itemIndex) => <li key={itemIndex}><InlineText text={item} /></li>)}
      </List>;
    })}
  </div>;
}

export default function GuidePage() {
  const downloadGuide = () => {
    const file = new Blob([guideMarkdown], { type: 'text/markdown;charset=utf-8' });
    const url = URL.createObjectURL(file);
    const link = document.createElement('a');
    link.href = url;
    link.download = 'MZ-Telegram-Bots-Guide-ar.md';
    link.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  return (
    <main dir="rtl" className="min-h-[100dvh] bg-background px-4 py-6 text-foreground sm:py-10">
      <div className="mx-auto max-w-4xl">
        <header className="mb-5 flex flex-wrap items-center justify-between gap-4 rounded-lg border border-border bg-card px-4 py-3">
          <div className="flex items-center gap-3">
            <Logo />
            <div>
              <p className="font-bold">MZ Telegram Bots</p>
              <p className="text-xs text-muted-foreground">دليل الإعداد والتشغيل</p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={downloadGuide}
              className="inline-flex items-center gap-2 rounded-md border border-border px-3 py-2 text-sm font-semibold hover:border-gold/60 hover:text-gold"
              data-testid="button-download-guide"
            >
              <Download className="size-4" />
              تنزيل الدليل
            </button>
            <Link href="/login" className="inline-flex items-center gap-2 rounded-md border border-border px-3 py-2 text-sm font-semibold hover:border-gold/60 hover:text-gold" data-testid="link-close-guide">
              <X className="size-4" />
              إغلاق الدليل
            </Link>
          </div>
        </header>

        <article className="rounded-lg border border-card-border bg-card p-5 shadow-sm sm:p-8">
          <div className="mb-5 flex items-center gap-2 text-sm font-semibold text-gold">
            <BookOpen className="size-4" />
            دليل عام — لا يتطلب تسجيل الدخول
          </div>
          <GuideContent />
        </article>
        <p className="px-2 py-5 text-center text-xs text-muted-foreground">
          لا تضع كلمات المرور أو رموز Telegram أو بيانات الاتصال بقاعدة البيانات في المستودع أو في هذه الصفحة.
        </p>
      </div>
    </main>
  );
}
