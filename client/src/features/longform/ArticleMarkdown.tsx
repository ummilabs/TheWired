import { useMemo } from "react";
import Markdown, { type Components, type UrlTransform } from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeHighlight from "rehype-highlight";
import { ClickToLoad } from "@/components/media/ClickToLoad";
import { SafeImage } from "@/features/ai/markdown/SafeImage";
import { safeHref, safeImageSrc } from "@/features/ai/markdown/safeUrl";
import { remarkRealHost } from "@/lib/content/remarkRealHost";
import "./articleBody.css";

/**
 * Renders long-form article markdown (kind:30023 body) — the SINGLE place this
 * config lives, shared by the reader and the editor's live preview.
 *
 * SECURITY: article bodies are attacker-controlled. We rely on react-markdown's
 * safe defaults — raw HTML is NOT rendered. Do NOT add `rehype-raw` or
 * `allowDangerousHtml` here; that would re-open HTML injection on every article
 * anyone publishes. See the `nostr-security` skill (§ "Longform markdown").
 *
 * URLs: react-markdown's default transform only strips a few dangerous
 * schemes and lets protocol-relative (`//host`) and relative URLs through, which
 * resolve against the privileged app origin. `urlTransform` below allow-lists
 * absolute http(s)/mailto/nostr for links and absolute http(s) for images (the
 * same `safeHref`/`safeImageSrc` the AI chat uses); anything else loses its
 * attribute entirely. The author's literal URL is kept when it passes.
 * `remarkRealHost` prints the real host after a label that names another site.
 */
const urlTransform: UrlTransform = (url, key) => {
  const ok = key === "src" ? safeImageSrc(url) : safeHref(url);
  return ok ? url : undefined;
};

const components: Components = {
  img: ({ src, alt, node: _node, ...props }) =>
    typeof src === "string" && src ? (
      <ClickToLoad url={src} what="image">
        <img src={src} alt={alt ?? ""} loading="lazy" {...props} />
      </ClickToLoad>
    ) : null,
  a: ({ href, children, node: _node, ...props }) =>
    href ? (
      // `dir`: a direction override earlier in the line would turn the label around.
      <a href={href} dir="auto" target="_blank" rel="noopener noreferrer" {...props}>
        {children}
      </a>
    ) : (
      <span {...props}>{children}</span>
    ),
  // A wide table scrolls by itself, not the page.
  table: ({ children }) => (
    <div className="my-3 overflow-x-auto">
      <table>{children}</table>
    </div>
  ),
};

/** For a text from the assistant: a picture waits for a click whatever the media setting says, as in the chat. */
const withWaitingPictures = (shown: Set<string>): Components => ({
  ...components,
  img: ({ src, alt, node: _node, ...props }) => {
    if (typeof src !== "string" || !src) return null;
    return shown.has(src) ? (
      <img src={src} alt={alt ?? ""} loading="lazy" {...props} />
    ) : (
      <SafeImage key={src} src={src} alt={alt} className="" onLoaded={() => shown.add(src)} />
    );
  },
});

/** What counts as Markdown in an article, here and in the rich text editor. */
const syntax = [remarkGfm];
const remarkPlugins = [...syntax, remarkRealHost];
const rehypePlugins = [rehypeHighlight];

/** With `shownPictures`, all other pictures wait for a click (see `ArticleEditor`). */
export function ArticleMarkdown({ content, shownPictures }: { content: string; shownPictures?: Set<string> }) {
  const parts = useMemo(() => (shownPictures ? withWaitingPictures(shownPictures) : components), [shownPictures]);
  return (
    <div className="article-body">
      <Markdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={rehypePlugins}
        urlTransform={urlTransform}
        components={parts}
      >
        {content}
      </Markdown>
    </div>
  );
}

/** A node of the tree an article is drawn from. */
export interface MdNode {
  type: string;
  children?: MdNode[];
  value?: string;
  identifier?: string;
  url?: string;
  title?: string | null;
  alt?: string | null;
  depth?: number;
  ordered?: boolean | null;
  start?: number | null;
  spread?: boolean | null;
  checked?: boolean | null;
  lang?: string | null;
  meta?: string | null;
}

/**
 * The tree an article is drawn from. The rich text editor opens articles with
 * it, so both read them the same way. `Markdown` is called for its parser alone.
 */
export function parseArticle(content: string): MdNode {
  let tree: MdNode = { type: "root" };
  const keep = () => (root: MdNode) => {
    tree = root;
    return { type: "root", children: [] };
  };
  Markdown({ children: content, remarkPlugins: [...syntax, keep] });
  return tree;
}
