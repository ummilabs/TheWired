import { lastWord, namesAnotherSite, seenText } from "./linkLabel";

/**
 * remark plugin for markdown that other people write (articles, AI answers):
 * a link whose label reads as another site's address gets its real host
 * printed after it. "[github.com](https://evil.example)" becomes
 * "github.com (evil.example)". The app shows no address on hover, so the label
 * would be all a reader has to go by.
 *
 * The text that touches the label counts too: "github.[com](…)" and
 * "[github](…).com" read as "github.com". Chat messages have a stricter rule of
 * their own (`messageBlocks.ts`).
 */

interface MdNode {
  type: string;
  value?: string;
  url?: string;
  identifier?: string;
  children?: MdNode[];
  data?: { hName?: string; hProperties?: Record<string, string> };
}

/** The nodes that hold a run of text. */
const TEXT_BLOCKS = new Set(["paragraph", "heading", "tableCell"]);
/** How far a word is followed to either side of a label. */
const REACH = 512;

/** Where a link leads: what to compare the label with, and what to print. */
function destination(url: string | undefined): { host: string; shown: string } | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return { host: parsed.hostname, shown: parsed.hostname };
    }
    if (parsed.protocol === "mailto:") {
      return { host: parsed.pathname.split("@").pop() ?? "", shown: parsed.pathname };
    }
    if (parsed.protocol === "nostr:") return { host: "", shown: "nostr" };
  } catch {
    // Not an address: it is not drawn as a link.
  }
  return null;
}

function markLinks(block: MdNode, definitions: Map<string, string>): void {
  let flow = "";
  const links: { parent: MdNode; node: MdNode; from: number; to: number }[] = [];
  const read = (node: MdNode) => {
    if (typeof node.value === "string") flow += node.value;
    if (node.type === "break") flow += "\n";
    for (const child of node.children ?? []) {
      const from = flow.length;
      read(child);
      if (child.type === "link" || child.type === "linkReference") {
        links.push({ parent: node, node: child, from, to: flow.length });
      }
    }
  };
  read(block);

  const hosts = new Map<MdNode, MdNode>();
  for (const { node, from, to } of links) {
    const target = destination(node.url ?? definitions.get(node.identifier ?? ""));
    if (!target) continue;
    const before = lastWord(seenText(flow.slice(Math.max(0, from - REACH), from)));
    const after = /^[\p{L}\p{M}\p{N}.-]*/u.exec(seenText(flow.slice(to, to + REACH)))?.[0] ?? "";
    // Read again once joined: a full stop of another script counts between letters only.
    if (!namesAnotherSite(seenText(before + seenText(flow.slice(from, to)) + after), target.host)) continue;
    hosts.set(node, {
      type: "realHost",
      // <bdi>: a direction override earlier in the line would print it back to front.
      data: { hName: "bdi", hProperties: { className: "text-muted" } },
      children: [{ type: "text", value: ` (${target.shown})` }],
    });
  }
  for (const parent of new Set(links.map((link) => link.parent))) {
    parent.children = parent.children?.flatMap((child) => {
      const host = hosts.get(child);
      return host ? [child, host] : [child];
    });
  }
}

export function remarkRealHost() {
  return (tree: MdNode): void => {
    const definitions = new Map<string, string>();
    const blocks: MdNode[] = [];
    const visit = (node: MdNode) => {
      if (node.type === "definition" && node.identifier && node.url && !definitions.has(node.identifier)) {
        definitions.set(node.identifier, node.url);
      }
      if (TEXT_BLOCKS.has(node.type)) blocks.push(node);
      else node.children?.forEach(visit);
    };
    visit(tree);
    for (const block of blocks) markLinks(block, definitions);
  };
}
