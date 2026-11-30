"use client";

import { memo } from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkBreaks from "remark-breaks";
import remarkGfm from "remark-gfm";
import { cn } from "@/lib/utils";

export type MentionActor = { id: string; handle: string; name: string };

const MENTION = "#mention:";

/**
 * Turns known mentions (`@[actor-id]` as stored, or `@handle`) into links the renderer draws as chips.
 * Code is left alone, so a mention written as code stays code.
 */
function withMentions(text: string, actors: MentionActor[]): string {
  return text
    .split(/(```[\s\S]*?```|`[^`\n]*`)/g)
    .map((part, index) =>
      index % 2 === 1
        ? part
        : part.replace(/@\[([^\]\n]+)\]|@([\w.-]+(?:\/[\w.-]+)?)/g, (whole, id?: string, handle?: string) => {
            const actor = actors.find((each) => each.id === (id ?? handle) || each.handle === (id ?? handle));
            if (!actor) return whole;
            return `[@${actor.name.replace(/[[\]\\]/g, "")}](${MENTION}${encodeURIComponent(actor.id)})`;
          }),
    )
    .join("");
}

function components(actors: MentionActor[], me: string): Components {
  return {
    h1: ({ children }) => <h1 className="mt-3 mb-1.5 text-xl font-semibold first:mt-0">{children}</h1>,
    h2: ({ children }) => <h2 className="mt-3 mb-1.5 text-lg font-semibold first:mt-0">{children}</h2>,
    h3: ({ children }) => <h3 className="mt-2.5 mb-1 text-base font-semibold first:mt-0">{children}</h3>,
    h4: ({ children }) => <h4 className="mt-2 mb-1 text-[15px] font-semibold first:mt-0">{children}</h4>,
    h5: ({ children }) => <h5 className="mt-2 mb-1 text-sm font-semibold first:mt-0">{children}</h5>,
    h6: ({ children }) => <h6 className="mt-2 mb-1 text-sm font-semibold text-muted-foreground first:mt-0">{children}</h6>,
    p: ({ children }) => <p className="my-1.5 first:mt-0 last:mb-0">{children}</p>,
    strong: ({ children }) => <strong className="font-semibold text-foreground">{children}</strong>,
    ul: ({ children }) => <ul className="my-1.5 list-disc space-y-0.5 pl-5">{children}</ul>,
    ol: ({ children }) => <ol className="my-1.5 list-decimal space-y-0.5 pl-5">{children}</ol>,
    li: ({ children }) => <li className="pl-0.5">{children}</li>,
    blockquote: ({ children }) => <blockquote className="my-1.5 border-l-2 pl-3 text-muted-foreground">{children}</blockquote>,
    hr: () => <hr className="my-3 border-border" />,
    pre: ({ children }) => <pre className="my-2 max-sm:max-w-full overflow-x-auto rounded-lg bg-muted p-3 font-mono text-[13px] leading-normal [&_code]:bg-transparent [&_code]:p-0">{children}</pre>,
    code: ({ children }) => <code className="rounded bg-muted px-1 py-0.5 font-mono text-[13px]">{children}</code>,
    table: ({ children }) => (
      <div className="my-2 overflow-x-auto">
        <table className="w-full border-collapse text-sm">{children}</table>
      </div>
    ),
    th: ({ children }) => <th className="border px-2 py-1 text-left font-semibold">{children}</th>,
    td: ({ children }) => <td className="border px-2 py-1">{children}</td>,
    img: ({ src, alt }) => (
      // eslint-disable-next-line @next/next/no-img-element
      <img src={typeof src === "string" ? src : undefined} alt={alt ?? ""} className="max-sm:my-2 max-sm:h-auto max-sm:max-w-full max-sm:rounded-lg" />
    ),
    input: ({ checked }) => <input type="checkbox" checked={checked} readOnly disabled className="mr-1.5 align-middle" />,
    a: ({ href, children }) => {
      if (href?.startsWith(MENTION)) {
        const id = decodeURIComponent(href.slice(MENTION.length));
        const actor = actors.find((each) => each.id === id);
        return (
          <span title={actor?.handle} className={cn("rounded-md px-1.5 py-0.5 text-sm font-medium", id === me ? "bg-amber-100 text-amber-900 dark:bg-amber-950 dark:text-amber-200" : "bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-300")}>
            {children}
          </span>
        );
      }
      return (
        <a href={href} target="_blank" rel="noreferrer" className="text-blue-700 underline underline-offset-2 hover:text-blue-900 dark:text-blue-400 dark:hover:text-blue-300">
          {children}
        </a>
      );
    },
  };
}

/** Message text as Markdown (bold, headings, lists, code, tables, links), with mentions drawn as chips. */
export const Markdown = memo(function Markdown({ text, actors, me }: { text: string; actors: MentionActor[]; me: string }) {
  return (
    <div className="break-words text-[15px] max-sm:[overflow-wrap:anywhere] leading-relaxed text-foreground/90">
      <ReactMarkdown remarkPlugins={[remarkGfm, remarkBreaks]} components={components(actors, me)}>
        {withMentions(text, actors)}
      </ReactMarkdown>
    </div>
  );
});
