"use client";

import "@assistant-ui/react-markdown/styles/dot.css";

import {
  type CodeHeaderProps,
  useIsMarkdownCodeBlock,
} from "@assistant-ui/react-markdown";
import type { TextMessagePartProps } from "@assistant-ui/react";
import { type ComponentProps, type FC, useMemo } from "react";
import { CheckIcon, CopyIcon } from "lucide-react";

import { TooltipIconButton } from "@/components/assistant-ui/elements/tooltip-icon-button";
import { useCopyToClipboard } from "@/hooks/use-copy-to-clipboard";
import { cn } from "@/lib/utils";
import {
  MarkdownText as BaseMarkdownText,
  resolveFileReference,
  resolveInlineFileReference,
  useWorkspaceFileLink,
  useWorkspaceOpen,
  type MarkdownComponents,
} from "@gps/transport-client";

/**
 * Markdown renderer for assistant text parts — this app's skin over the
 * shared mechanism (`BaseMarkdownText` from `@gps/transport-client`:
 * GFM, shallow-stable component maps, streaming caret). This file only styles
 * each element (Tailwind/shadcn) and adds the code-block copy button.
 * `MarkdownTextPrimitive` reads the part text from its message-part context,
 * so the component needs no props of its own.
 */

const CodeHeader: FC<CodeHeaderProps> = ({ language, code }) => {
  const { isCopied, copyToClipboard } = useCopyToClipboard();
  const onCopy = () => {
    if (!code || isCopied) return;
    copyToClipboard(code);
  };

  return (
    <div className="aui-code-header-root border-(--code-border) bg-(--code-bg) mt-3 flex items-center justify-between rounded-t-xl border border-b-0 px-3.5 py-1.5 text-xs">
      <span className="aui-code-header-language text-muted-foreground font-medium lowercase">
        {language}
      </span>
      <TooltipIconButton tooltip="Copy" onClick={onCopy}>
        {!isCopied && (
          <CopyIcon className="animate-in zoom-in-75 fade-in duration-150" />
        )}
        {isCopied && (
          <CheckIcon className="animate-in zoom-in-50 fade-in duration-200 ease-out" />
        )}
      </TooltipIconButton>
    </div>
  );
};

/**
 * A markdown link that is workspace-aware: when the app provides an open-file
 * handler and the href resolves to a workspace path, clicking opens it in the
 * in-app viewer instead of navigating. Everything else stays a normal link.
 */
const WorkspaceAwareLink: FC<ComponentProps<"a">> = ({
  className,
  href,
  children,
  ...props
}) => {
  const onOpen = useWorkspaceOpen();
  const ref = href ? resolveFileReference(href, {}) : null;
  const classes = cn(
    "aui-md-a text-primary hover:text-primary/80 underline underline-offset-2",
    className,
  );

  if (ref && onOpen) {
    return (
      <button
        type="button"
        title={ref.workspacePath}
        className={cn(classes, "cursor-pointer")}
        onClick={() => onOpen(ref)}
      >
        {children}
      </button>
    );
  }
  return (
    <a className={classes} href={href} {...props}>
      {children}
    </a>
  );
};

/**
 * Inline code that names a workspace file becomes a clickable link ONCE the
 * workspace confirms the file exists; anything else (a tool name, a shell
 * command, a directory) stays ordinary inline code. Renders monospace but in
 * the link skin (blue, underlined).
 */
const InlineWorkspaceCode: FC<{ code: string; className?: string }> = ({
  code,
  className,
}) => {
  const onOpen = useWorkspaceOpen();
  const ref = useMemo(() => resolveInlineFileReference(code), [code]);
  const state = useWorkspaceFileLink(ref?.workspacePath ?? null);

  if (ref && state === "exists" && onOpen) {
    return (
      <button
        type="button"
        title={ref.workspacePath}
        className={cn(
          "aui-md-a text-primary hover:text-primary/80 cursor-pointer font-mono text-[0.85em] underline underline-offset-2",
          className,
        )}
        onClick={() => onOpen(ref)}
      >
        {code}
      </button>
    );
  }
  return (
    <code
      className={cn(
        "aui-md-inline-code bg-(--code-bg) text-(--code-fg) rounded-md px-1.5 py-0.5 font-mono text-[0.85em]",
        className,
      )}
    >
      {code}
    </code>
  );
};

const defaultComponents: MarkdownComponents = {
  h1: ({ className, ...props }) => (
    <h1
      className={cn(
        "aui-md-h1 mt-5 mb-2 scroll-m-20 text-xl font-semibold first:mt-0 last:mb-0",
        className,
      )}
      {...props}
    />
  ),
  h2: ({ className, ...props }) => (
    <h2
      className={cn(
        "aui-md-h2 mt-5 mb-2 scroll-m-20 text-lg font-semibold first:mt-0 last:mb-0",
        className,
      )}
      {...props}
    />
  ),
  h3: ({ className, ...props }) => (
    <h3
      className={cn(
        "aui-md-h3 mt-4 mb-1.5 scroll-m-20 text-base font-semibold first:mt-0 last:mb-0",
        className,
      )}
      {...props}
    />
  ),
  h4: ({ className, ...props }) => (
    <h4
      className={cn(
        "aui-md-h4 mt-3.5 mb-1 scroll-m-20 text-base font-medium first:mt-0 last:mb-0",
        className,
      )}
      {...props}
    />
  ),
  h5: ({ className, ...props }) => (
    <h5
      className={cn(
        "aui-md-h5 mt-3 mb-1 text-sm font-semibold first:mt-0 last:mb-0",
        className,
      )}
      {...props}
    />
  ),
  h6: ({ className, ...props }) => (
    <h6
      className={cn(
        "aui-md-h6 mt-3 mb-1 text-sm font-medium first:mt-0 last:mb-0",
        className,
      )}
      {...props}
    />
  ),
  p: ({ className, ...props }) => (
    <p
      className={cn(
        "aui-md-p my-3 leading-relaxed first:mt-0 last:mb-0",
        className,
      )}
      {...props}
    />
  ),
  a: WorkspaceAwareLink,
  blockquote: ({ className, ...props }) => (
    <blockquote
      className={cn(
        "aui-md-blockquote border-muted-foreground/30 text-muted-foreground my-3 border-s-2 ps-4",
        className,
      )}
      {...props}
    />
  ),
  ul: ({ className, ...props }) => (
    <ul
      className={cn(
        "aui-md-ul marker:text-muted-foreground my-3 ms-5 list-disc [&>li]:mt-1",
        className,
      )}
      {...props}
    />
  ),
  ol: ({ className, ...props }) => (
    <ol
      className={cn(
        "aui-md-ol marker:text-muted-foreground my-3 ms-5 list-decimal [&>li]:mt-1",
        className,
      )}
      {...props}
    />
  ),
  hr: ({ className, ...props }) => (
    <hr
      className={cn("aui-md-hr border-muted-foreground/20 my-3", className)}
      {...props}
    />
  ),
  table: ({ className, ...props }) => (
    <div className="aui-md-table-wrapper my-3 overflow-x-auto">
      <table
        className={cn(
          "aui-md-table w-full border-separate border-spacing-0",
          className,
        )}
        {...props}
      />
    </div>
  ),
  th: ({ className, ...props }) => (
    <th
      className={cn(
        "aui-md-th bg-muted px-3 py-1.5 text-start font-medium first:rounded-gps-lg last:rounded-se-lg [[align=center]]:text-center [[align=right]]:text-right",
        className,
      )}
      {...props}
    />
  ),
  td: ({ className, ...props }) => (
    <td
      className={cn(
        "aui-md-td border-muted-foreground/20 border-s border-b px-3 py-1.5 text-start last:border-e [[align=center]]:text-center [[align=right]]:text-right",
        className,
      )}
      {...props}
    />
  ),
  tr: ({ className, ...props }) => (
    <tr
      className={cn(
        "aui-md-tr m-0 border-b p-0 first:border-t [&:last-child>td:first-child]:rounded-es-lg [&:last-child>td:last-child]:rounded-ee-lg",
        className,
      )}
      {...props}
    />
  ),
  li: ({ className, ...props }) => (
    <li className={cn("aui-md-li leading-relaxed", className)} {...props} />
  ),
  strong: ({ className, ...props }) => (
    <strong
      className={cn("aui-md-strong font-semibold", className)}
      {...props}
    />
  ),
  sup: ({ className, ...props }) => (
    <sup
      className={cn("aui-md-sup [&>a]:text-xs [&>a]:no-underline", className)}
      {...props}
    />
  ),
  pre: ({ className, ...props }) => (
    <pre
      className={cn(
        "aui-md-pre border-(--code-border) bg-(--code-bg) text-(--code-fg) overflow-x-auto rounded-t-none rounded-b-xl border border-t-0 p-3.5 text-[13px] leading-relaxed",
        className,
      )}
      {...props}
    />
  ),
  code: function Code({ className, children, ...props }) {
    const isCodeBlock = useIsMarkdownCodeBlock();
    if (isCodeBlock) {
      return (
        <code className={className} {...props}>
          {children}
        </code>
      );
    }
    return <InlineWorkspaceCode code={String(children ?? "")} className={className} />;
  },
  CodeHeader,
};

/** The styled text renderer used by the thread and reasoning part maps. */
export const MarkdownText: FC<Partial<TextMessagePartProps>> = (props) => (
  <BaseMarkdownText components={defaultComponents} {...props} />
);
