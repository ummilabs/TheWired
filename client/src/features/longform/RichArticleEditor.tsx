import {
  useCallback, useEffect, useLayoutEffect, useRef, useState, type Dispatch, type SetStateAction,
} from "react";
import { useEditor, EditorContent, type Editor } from "@tiptap/react";
import Placeholder from "@tiptap/extension-placeholder";
import {
  Bold,
  Italic,
  Code,
  Quote,
  List,
  ListOrdered,
  Link2,
  Image as ImageIcon,
  Type,
  Loader2,
  Check,
  X,
} from "lucide-react";
import type { UploadContext } from "@ishtarservices/core";
import { insertImage } from "@/lib/content/markdownBlock";
import { uploadWithContext } from "@/lib/media/uploadPlan";
import { articleExtensions, openArticle } from "./articleDocument";
import { writeArticle } from "./articleWriter";
import { useClickOutside } from "@/hooks/useClickOutside";
import "./richEditor.css";

interface RichArticleEditorProps {
  /** Article body as Markdown — the single source of truth. */
  value: string;
  onChange: Dispatch<SetStateAction<string>>;
  /** Called in place of opening an article the editor would lose a part of, with a name for that part. */
  onNotKept: (what: string) => void;
  /** For a text from the assistant: the addresses of pictures that need no click. All others wait for one. */
  shownPictures?: Set<string>;
  placeholder?: string;
  /** Where inserted images are stored — follows the article's audience. */
  uploadContext: UploadContext;
  /** Called with each uploaded image URL. */
  onUploaded?: (url: string, context: UploadContext) => void;
}

const EDITOR_CLASS =
  "prose prose-invert max-w-none min-h-[360px] px-4 py-3 focus:outline-none " +
  "prose-headings:text-heading prose-strong:text-heading prose-p:text-body " +
  "prose-a:text-primary-soft prose-code:text-primary-soft prose-pre:bg-panel " +
  "prose-blockquote:text-soft prose-li:text-body";

function imageFileFrom(list: DataTransferItemList | null | undefined): File | null {
  if (!list) return null;
  for (const item of list) {
    if (item.kind === "file") {
      const f = item.getAsFile();
      if (f && f.type.startsWith("image/")) return f;
    }
  }
  return null;
}

/**
 * WYSIWYG article body editor (Tiptap/ProseMirror) that reads and writes plain
 * Markdown, so it drops into the existing editor without changing the publish,
 * preview, or draft pipeline. Lazy-loaded by {@link ArticleEditor} to keep
 * ProseMirror out of the main bundle.
 *
 * It opens an article only when nothing of it would get lost, and otherwise
 * calls `onNotKept` and shows nothing (see `articleDocument.ts`).
 */
export function RichArticleEditor({
  value, onChange, onNotKept, shownPictures, placeholder, uploadContext, onUploaded,
}: RichArticleEditorProps) {
  const [opened] = useState(() => openArticle(value));
  const [extensions] = useState(() => [
    ...articleExtensions(shownPictures),
    Placeholder.configure({ placeholder: placeholder ?? "Write your article…" }),
  ]);
  // The text this editor opened or wrote last. Any other text came from outside.
  const known = useRef(value);
  const editorRef = useRef<Editor | null>(null);
  // The editor's paste/drop handlers are bound once; read the latest audience.
  const uploadRef = useRef({ uploadContext, onUploaded, onChange });
  uploadRef.current = { uploadContext, onUploaded, onChange };
  const fileRef = useRef<HTMLInputElement>(null);
  const [uploading, setUploading] = useState(false);
  const [showHeadings, setShowHeadings] = useState(false);
  const [showLink, setShowLink] = useState(false);
  const [linkUrl, setLinkUrl] = useState("");
  const headingRef = useRef<HTMLDivElement>(null);
  const linkRef = useRef<HTMLDivElement>(null);

  useClickOutside(headingRef, () => setShowHeadings(false), showHeadings);
  useClickOutside(linkRef, () => setShowLink(false), showLink);

  const insertImageFromFile = useCallback(async (file: File) => {
    const ed = editorRef.current;
    if (!ed || !file.type.startsWith("image/")) return;
    setUploading(true);
    try {
      const ctx = uploadRef.current.uploadContext;
      const res = await uploadWithContext(file, ctx);
      uploadRef.current.onUploaded?.(res.url, ctx);
      const alt = file.name.replace(/\.[^.]+$/, "");
      if (ed.isDestroyed) {
        // Another view is open by now, and only the parent has the text.
        uploadRef.current.onChange((now) => insertImage(now, now.length, now.length, { url: res.url, alt }).newValue);
        return;
      }
      const image = { type: "image", attrs: { src: res.url, alt } };
      // On a line of its own behind what is selected, and writing goes on below it.
      ed.chain()
        .focus()
        .setTextSelection(ed.state.selection.to)
        .insertContent([{ type: "paragraph", content: [image] }, { type: "paragraph" }])
        .run();
    } catch {
      /* upload failed — surfaced by the editor's empty insert (no-op) */
    } finally {
      setUploading(false);
    }
  }, []);

  const editor = useEditor({
    immediatelyRender: false,
    extensions,
    content: "doc" in opened ? opened.doc : null,
    // Pasted Markdown is read before these run. In other text "2 * 3 * 4" is not italic.
    enablePasteRules: ["link"],
    editorProps: {
      attributes: { class: EDITOR_CLASS },
      handlePaste: (_view, event) => {
        const file = imageFileFrom(event.clipboardData?.items);
        if (file) {
          insertImageFromFile(file);
          return true;
        }
        return false;
      },
      handleDrop: (_view, event) => {
        const file = imageFileFrom(event.dataTransfer?.items);
        if (file) {
          event.preventDefault();
          insertImageFromFile(file);
          return true;
        }
        return false;
      },
    },
    onUpdate: ({ editor }) => {
      known.current = writeArticle(editor);
      onChange(known.current);
    },
  });

  useEffect(() => {
    editorRef.current = editor;
  }, [editor]);

  // A layout effect: no key press can come between a render and the comparison,
  // or the text it made would count as one from outside.
  useLayoutEffect(() => {
    if ("notKept" in opened) {
      onNotKept(opened.notKept);
      return;
    }
    if (!editor || value === known.current) return;
    const before = known.current;
    known.current = value;
    // An image that was still uploading when the view changed arrives on a line at
    // the end. Only that is new: the cursor stays, and so does a space that was
    // just typed, which Markdown does not have.
    const isLineAdded = value.startsWith(before) && (/(^|\n)$/.test(before) || value[before.length] === "\n");
    const next = openArticle(isLineAdded ? value.slice(before.length) : value);
    if ("notKept" in next) onNotKept(next.notKept);
    else if (!isLineAdded) editor.commands.setContent(next.doc, false);
    else {
      editor.chain()
        .setMeta("preventUpdate", true)
        .insertContentAt(editor.state.doc.content.size, next.doc.content ?? [], { updateSelection: false })
        .run();
    }
  }, [opened, editor, value, onNotKept]);

  const applyLink = () => {
    const url = linkUrl.trim();
    setShowLink(false);
    if (!editor) return;
    if (!url) {
      editor.chain().focus().extendMarkRange("link").unsetLink().run();
    } else {
      editor.chain().focus().extendMarkRange("link").setLink({ href: url }).run();
    }
  };

  const btn = (active: boolean) =>
    `flex items-center justify-center rounded-md p-1.5 transition-colors ${
      active ? "bg-primary/20 text-primary" : "text-soft hover:bg-surface-hover hover:text-heading"
    }`;

  if ("notKept" in opened) return null;

  return (
    <div className="overflow-hidden rounded-xl border border-border/60">
      {/* Toolbar */}
      <div className="relative flex flex-wrap items-center gap-0.5 border-b border-border px-2 py-1.5">
        <button
          type="button"
          title="Bold"
          className={btn(!!editor?.isActive("bold"))}
          onMouseDown={(e) => { e.preventDefault(); editor?.chain().focus().toggleBold().run(); }}
        >
          <Bold size={16} />
        </button>
        <button
          type="button"
          title="Italic"
          className={btn(!!editor?.isActive("italic"))}
          onMouseDown={(e) => { e.preventDefault(); editor?.chain().focus().toggleItalic().run(); }}
        >
          <Italic size={16} />
        </button>

        {/* Heading menu */}
        <div className="relative" ref={headingRef}>
          <button
            type="button"
            title="Heading"
            className={btn(!!editor?.isActive("heading"))}
            onMouseDown={(e) => { e.preventDefault(); setShowHeadings((v) => !v); }}
          >
            <Type size={16} />
          </button>
          {showHeadings && (
            <div
              className="absolute left-0 top-full z-50 mt-1 w-40 overflow-hidden rounded-lg border border-border-light"
              style={{ backgroundColor: "var(--color-card)", boxShadow: "var(--shadow-elevated)" }}
            >
              {([
                { level: 1 as const, label: "Big title", cls: "text-base font-bold" },
                { level: 2 as const, label: "Section title", cls: "text-sm font-semibold" },
                { level: 3 as const, label: "Small title", cls: "text-xs font-semibold" },
              ]).map((h) => (
                <button
                  key={h.level}
                  type="button"
                  className={`block w-full px-3 py-2 text-left text-heading hover:bg-surface-hover ${h.cls} ${
                    editor?.isActive("heading", { level: h.level }) ? "bg-primary/10" : ""
                  }`}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    setShowHeadings(false);
                    editor?.chain().focus().toggleHeading({ level: h.level }).run();
                  }}
                >
                  {h.label}
                </button>
              ))}
            </div>
          )}
        </div>

        <span className="mx-1 h-5 w-px bg-border" />

        <button
          type="button"
          title="Bulleted list"
          className={btn(!!editor?.isActive("bulletList"))}
          onMouseDown={(e) => { e.preventDefault(); editor?.chain().focus().toggleBulletList().run(); }}
        >
          <List size={16} />
        </button>
        <button
          type="button"
          title="Numbered list"
          className={btn(!!editor?.isActive("orderedList"))}
          onMouseDown={(e) => { e.preventDefault(); editor?.chain().focus().toggleOrderedList().run(); }}
        >
          <ListOrdered size={16} />
        </button>
        <button
          type="button"
          title="Quote"
          className={btn(!!editor?.isActive("blockquote"))}
          onMouseDown={(e) => { e.preventDefault(); editor?.chain().focus().toggleBlockquote().run(); }}
        >
          <Quote size={16} />
        </button>

        <span className="mx-1 h-5 w-px bg-border" />

        {/* Link */}
        <div className="relative" ref={linkRef}>
          <button
            type="button"
            title="Insert link"
            className={btn(!!editor?.isActive("link"))}
            onMouseDown={(e) => {
              e.preventDefault();
              setLinkUrl(editor?.getAttributes("link").href ?? "");
              setShowLink(true);
            }}
          >
            <Link2 size={16} />
          </button>
          {showLink && (
            <div
              className="absolute left-0 top-full z-50 mt-1 flex w-72 items-center gap-1 rounded-lg border border-border-light p-1.5"
              style={{ backgroundColor: "var(--color-card)", boxShadow: "var(--shadow-elevated)" }}
            >
              <input
                autoFocus
                value={linkUrl}
                onChange={(e) => setLinkUrl(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") { e.preventDefault(); applyLink(); }
                  if (e.key === "Escape") { e.preventDefault(); setShowLink(false); }
                }}
                placeholder="Paste a link (https://…)"
                className="min-w-0 flex-1 rounded-md border border-border bg-field px-2 py-1 text-xs text-heading placeholder-muted outline-none focus:border-primary/40"
              />
              <button type="button" title="Apply" className="rounded-md p-1 text-primary hover:bg-surface-hover" onMouseDown={(e) => { e.preventDefault(); applyLink(); }}>
                <Check size={14} />
              </button>
              <button type="button" title="Cancel" className="rounded-md p-1 text-soft hover:bg-surface-hover" onMouseDown={(e) => { e.preventDefault(); setShowLink(false); }}>
                <X size={14} />
              </button>
            </div>
          )}
        </div>

        {/* Image */}
        <button
          type="button"
          title="Add image"
          className={btn(false)}
          disabled={uploading}
          onMouseDown={(e) => { e.preventDefault(); fileRef.current?.click(); }}
        >
          {uploading ? <Loader2 size={16} className="animate-spin" /> : <ImageIcon size={16} />}
        </button>

        <span className="mx-1 h-5 w-px bg-border" />

        <button
          type="button"
          title="Inline code"
          className={btn(!!editor?.isActive("code"))}
          onMouseDown={(e) => { e.preventDefault(); editor?.chain().focus().toggleCode().run(); }}
        >
          <Code size={16} />
        </button>
      </div>

      <EditorContent editor={editor} />

      <input
        ref={fileRef}
        type="file"
        accept="image/jpeg,image/png,image/webp,image/gif,image/avif"
        className="hidden"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) insertImageFromFile(f);
          e.target.value = "";
        }}
      />
    </div>
  );
}
