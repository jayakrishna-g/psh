import pierreDark from '@pierre/theme/pierre-dark';
import pierreLight from '@pierre/theme/pierre-light';
import { withReadableLightSyntax } from '@/lib/theme/readable-syntax';
import { memo, useContext, type ComponentProps } from 'react';
import {
  Streamdown,
  defaultRehypePlugins,
  defaultRemarkPlugins,
  defaultUrlTransform,
  type UrlTransform,
} from 'streamdown';
import { createCodePlugin, type ThemeInput } from '@streamdown/code';
// Streamdown's animations and KaTeX's math layout are used only here, so they
// load with this module rather than with the app's own styles.
import 'streamdown/styles.css';
import 'katex/dist/katex.min.css';

import { MermaidFence, SvgFence } from './diagram-fences';
import { createMathPlugin } from '@streamdown/math';
import { cjk } from '@streamdown/cjk';
import { cn } from '@/lib/utils';
import { QueryClientContext, useQuery } from '@tanstack/react-query';
import { useChatSession } from '@/features/chat/providers/chat-session-context';
import { useConversationVisible } from '@/chat-dock/conversation-visibility';
import { openFileInFilesPane } from '@/chat-dock/dock-actions';
import { FileTypeIcon } from '@/features/files/components/FileTypeIcon';
import { workspaceFileIndexQueryOptions } from '@/features/files/lib/workspace-files-queries';
import { useRuntimeUrlForWorkspace } from '@/providers/host-state-provider';
import { findIndexedFile, inlineCodeFileRef, isWebUrl, looksLikePath, toWorkspaceRelative } from './link-routing';
import { routeChatLink } from './link-actions';
import { canonicalChatHref } from '@shared/chat-route';
import { getHostStateSnapshot } from '@/providers/host-state-provider';
import { queryKeys } from '@/lib/query-keys';

// Plugins are constructed once at module load — referential stability lets
// Streamdown skip unnecessary re-highlights / re-renders across messages.
// Pierre's themes, as T3 Code highlights chat code and diffs alike; the diff
// viewer bundles the same two. Light syntax is darkened until it reads on
// every light code surface (T3's new design).
const code = createCodePlugin({
  themes: [withReadableLightSyntax(pierreLight) as ThemeInput, pierreDark as ThemeInput],
});

// `$...$` for inline math is the convention LLMs lean on.
const math = createMathPlugin({ singleDollarTextMath: true });

// ```mermaid and ```svg fences are drawn by our own components: pele for
// Mermaid syntax and the sanitized markup for SVG (`diagram-fences.tsx`). Both
// follow the theme through CSS variables, so nothing here depends on it.
const renderers = [
  { language: 'mermaid', component: MermaidFence },
  { language: 'svg', component: SvgFence },
];

// Built once: referential stability lets Streamdown skip re-highlighting
// unchanged blocks.
const PLUGINS = { code, math, cjk, renderers };

// Streamdown 2.5 adds table fullscreen to the default `controls={true}` set.
// Keep our existing table surface. Diagrams have their own bar
// (`diagram-fences.tsx`).
const STREAMDOWN_CONTROLS: NonNullable<ComponentProps<typeof Streamdown>['controls']> = {
  table: {
    copy: true,
    download: true,
    fullscreen: false,
  },
  code: true,
};

// Streamdown's bundled `harden` rehype plugin blocks bare relative URLs
// (e.g. `scripts/foo.ts`), rendering them as a greyed-out "[blocked]" span
// before our link router ever runs — so workspace file references the model
// emits become unclickable. Drop ONLY `harden` while keeping `raw` +
// `sanitize` (which still strip `javascript:` hrefs, `<script>`, and event
// handlers). The real link-security boundary is `routeChatLink`, which
// already confines file links to inside the workspace and never shell-opens
// arbitrary paths.
const [sanitize, schema] = defaultRehypePlugins.sanitize as [unknown, { protocols: Record<string, string[]> }];
const CHAT_SANITIZE = [sanitize, {
  ...schema, protocols: { ...schema.protocols, href: [...schema.protocols.href, 'cairnly'] },
}] as typeof defaultRehypePlugins.sanitize;
const REHYPE_PLUGINS = [defaultRehypePlugins.raw, CHAT_SANITIZE];
const chatUrlTransform: UrlTransform = (url, key, node) => {
  const chatHref = key === 'href' ? canonicalChatHref(url) : null;
  if (chatHref) return chatHref;
  return /^cairnly:/i.test(url) ? undefined : defaultUrlTransform(url, key, node);
};

// An artifact's document shows its images as `data:` URLs (its assets, which
// the sandbox-free Markdown view cannot load by path). Both the sanitizer and
// the URL transform drop that protocol, so artifact views allow it for images
// only; chat Markdown never does.
const [SANITIZE, SANITIZE_SCHEMA] = defaultRehypePlugins.sanitize as unknown as [
  unknown,
  { protocols?: Record<string, string[] | undefined> },
];
const DATA_IMAGE_REHYPE_PLUGINS = [
  defaultRehypePlugins.raw,
  [
    SANITIZE,
    {
      ...SANITIZE_SCHEMA,
      protocols: { ...SANITIZE_SCHEMA.protocols, src: [...(SANITIZE_SCHEMA.protocols?.src ?? []), 'data'] },
    },
  ],
] as typeof REHYPE_PLUGINS;
const DATA_IMAGE = /^data:image\/[\w.+-]+;base64,/i;
const dataImageUrlTransform: UrlTransform = (url, key, node) =>
  key === 'src' && node.tagName === 'img' && DATA_IMAGE.test(url) ? url : defaultUrlTransform(url, key, node);

// Disable Markdown's indented-code-block rule so ONLY fenced ``` blocks become
// code. LLMs always fence real code, but a text part that begins with stray
// leading whitespace — common right after a thinking block — would otherwise be
// turned into a code block, rendering prose (links and all) as raw monospace.
// Registered as a micromark `disable` extension on the parser.
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- unified plugin `this` is the Processor
function disableIndentedCode(this: any) {
  const data = this.data();
  (data.micromarkExtensions ??= []).push({ disable: { null: ['codeIndented'] } });
}
const REMARK_PLUGINS = [...Object.values(defaultRemarkPlugins), disableIndentedCode];

// ── Link routing ─────────────────────────────────────────────────────────────
// Links in assistant markdown are routed into the integrated side panel:
// web URLs → the browser pane, workspace file references → the file viewer.
// The policy (and its security boundary) lives in `./link-actions`, shared
// with the paths and URLs tool results list.

/**
 * Anchor renderer for markdown. Reads `ChatSessionContext` (not props) so the
 * enclosing `MARKDOWN_COMPONENTS` object stays referentially stable and
 * Streamdown's per-block memoization is preserved.
 */
const MarkdownLink: NonNullable<
  NonNullable<ComponentProps<typeof Streamdown>['components']>['a']
> = ({ children, href, onClick, className, ...props }) => {
  const session = useChatSession();
  const queryClient = useContext(QueryClientContext);
  const webUrl = isWebUrl(href);
  // Internal file references keep a dotted underline to distinguish the file
  // viewer from web navigation.
  const fileRef = !webUrl && Boolean(href) && looksLikePath(href!);
  if (!href) return <span className={className}>{children}</span>;
  return (
    <a
      {...props}
      href={href}
      // T3's link look lives in globals.css (.cairnly-assistant-prose .cairnly-markdown a); a file
      // reference is marked so it keeps its dotted rule.
      className={cn('cursor-pointer', className)}
      data-file-ref={fileRef || undefined}
      target={webUrl ? '_blank' : props.target}
      rel={webUrl ? 'noreferrer noopener' : props.rel}
      onClick={(event) => {
        onClick?.(event);
        if (event.defaultPrevented || !href) return;
        if (routeChatLink(href, event, session, async () => {
          const accountId = getHostStateSnapshot().user?.id;
          await Promise.all([
            queryClient?.invalidateQueries({ queryKey: queryKeys.workspaces() }),
            queryClient?.invalidateQueries({ queryKey: queryKeys.accountSpaces(accountId) }),
          ]);
        })) {
          event.preventDefault();
        }
      }}
    >
      {children}
    </a>
  );
};

/**
 * Inline code that names a workspace file becomes a file chip, as T3 Code
 * renders it: the file's icon and the path as written, opening the file (at
 * its `:line`) in the Files pane. Only a file the workspace index really has
 * gets one; anything else, and every span outside a chat, stays plain code.
 */
const MarkdownInlineCode: NonNullable<
  NonNullable<ComponentProps<typeof Streamdown>['components']>['inlineCode']
> = ({ node: _node, children, ...props }) => {
  const session = useChatSession();
  const visible = useConversationVisible();
  const text = typeof children === 'string' ? children : null;
  const ref = text ? inlineCodeFileRef(text) : null;
  const relativePath = ref && session?.paneId ? toWorkspaceRelative(ref.path, session.workspaceRoot) : null;
  const workspaceId = relativePath ? session?.workspaceId ?? null : null;
  const runtimeUrl = useRuntimeUrlForWorkspace(workspaceId);
  const index = useQuery(workspaceFileIndexQueryOptions(workspaceId, runtimeUrl, visible));
  const file = relativePath && index.data ? findIndexedFile(relativePath, index.data.paths) : null;
  if (!file || !ref || !session?.paneId) return <code {...props}>{children}</code>;
  const paneId = session.paneId;
  // A button with no href: a middle or modified click on a relative link
  // would go to the window-open handler (or navigate the app) instead of the
  // Files pane.
  return (
    <button
      type="button"
      className="cairnly-file-link"
      title={ref.line ? `${file}:${ref.line}` : file}
      onClick={() =>
        openFileInFilesPane(paneId, file, ref.line ? { line: ref.line, column: ref.column } : undefined)
      }
    >
      <FileTypeIcon path={file} className="size-3.5 shrink-0" />
      <span>{text}</span>
    </button>
  );
};

const MarkdownImage: NonNullable<
  NonNullable<ComponentProps<typeof Streamdown>['components']>['img']
> = ({ loading, decoding, ...props }) => (
  <img
    {...props}
    loading={loading ?? 'lazy'}
    decoding={decoding ?? 'async'}
  />
);

// Component overrides are hoisted to module scope so their identity is stable
// across every render. This is load-bearing for performance: Streamdown
// memoizes each markdown block and its per-block `React.memo` comparator
// shallow-compares the `components` object's function identities. A fresh
// `components` object (new `ol`/`ul`/`a` closures) on each render busts that
// memo and forces the ENTIRE document to re-parse + re-highlight every frame
// during streaming. Keeping these references stable lets Streamdown skip
// completed blocks ("zero work") and re-parse only the trailing block.
//
// Safe to hoist: semantic renderers are pure; `a` (MarkdownLink) reads its
// routing context via `useContext`, which does NOT change this object's
// identity, so the memoization invariant holds. These plain elements remove
// Streamdown's utility typography and let shadcn/typeset own prose styling.
const MARKDOWN_COMPONENTS: ComponentProps<typeof Streamdown>['components'] = {
  ol: ({ node: _node, ...props }) => <ol {...props} />,
  ul: ({ node: _node, ...props }) => <ul {...props} />,
  li: ({ node: _node, ...props }) => <li {...props} />,
  hr: ({ node: _node, ...props }) => <hr {...props} />,
  strong: ({ node: _node, ...props }) => <strong {...props} />,
  h1: ({ node: _node, ...props }) => <h1 {...props} />,
  h2: ({ node: _node, ...props }) => <h2 {...props} />,
  h3: ({ node: _node, ...props }) => <h3 {...props} />,
  h4: ({ node: _node, ...props }) => <h4 {...props} />,
  h5: ({ node: _node, ...props }) => <h5 {...props} />,
  h6: ({ node: _node, ...props }) => <h6 {...props} />,
  thead: ({ node: _node, ...props }) => <thead {...props} />,
  tbody: ({ node: _node, ...props }) => <tbody {...props} />,
  tr: ({ node: _node, ...props }) => <tr {...props} />,
  th: ({ node: _node, ...props }) => <th {...props} />,
  td: ({ node: _node, ...props }) => <td {...props} />,
  blockquote: ({ node: _node, ...props }) => <blockquote {...props} />,
  sup: ({ node: _node, ...props }) => <sup {...props} />,
  sub: ({ node: _node, ...props }) => <sub {...props} />,
  inlineCode: MarkdownInlineCode,
  a: MarkdownLink,
  img: MarkdownImage,
};

type MarkdownResponseProps = {
  children: string;
  isStreaming?: boolean;
  className?: string;
  /** Show `data:` images (an artifact's assets); off for chat Markdown. */
  dataImages?: boolean;
};

// Assistant timelines can contain several completed Markdown sections before
// the active trailing section. The parent necessarily re-renders for each
// streamed batch, but completed sections keep these primitive props unchanged.
// Keep them entirely outside that hot path instead of asking Streamdown to
// rediscover that every parsed block is unchanged.
export const MarkdownResponse = memo(function MarkdownResponse({
  children,
  isStreaming,
  className,
  dataImages = false,
}: MarkdownResponseProps) {
  return (
    <Streamdown
      className={cn(
        'typeset typeset-chat cairnly-markdown size-full',
        // Fades each newly inserted block in once while the reply streams;
        // text inside a block just grows (see globals.css).
        isStreaming && 'cairnly-markdown-streaming',
        className,
      )}
      mode="streaming"
      isAnimating={Boolean(isStreaming)}
      controls={STREAMDOWN_CONTROLS}
      plugins={PLUGINS}
      remarkPlugins={REMARK_PLUGINS}
      rehypePlugins={dataImages ? DATA_IMAGE_REHYPE_PLUGINS : REHYPE_PLUGINS}
      urlTransform={dataImages ? dataImageUrlTransform : chatUrlTransform}
      components={MARKDOWN_COMPONENTS}
    >
      {children}
    </Streamdown>
  );
});
