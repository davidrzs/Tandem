import { Extension } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { AllSelection, Plugin, PluginKey, TextSelection, type EditorState } from "@tiptap/pm/state";
import { Decoration, DecorationSet, type EditorView } from "@tiptap/pm/view";
import { storageGet, storageRemovePrefix, storageSet } from "../storage.js";
import { findPluginKey, type FindState } from "./find.js";
import { foldLayout, HASHED_KEY, headingKeys } from "./heading-fold-layout.js";

/**
 * Collapsible headings. A chevron in the left margin of every top-level
 * heading folds away everything under it, up to the next heading of the same
 * or a higher level (so folding an H2 hides its H3s too). Folding is reader
 * state, like a toggle's open/closed: decorations only, never a document
 * change, so it creates no edit, no blame, and nothing for collaborators.
 * Folds persist per document in localStorage, keyed by a hash of the heading
 * text, and are dropped on sign-out.
 */

interface FoldState {
  /** Keys (see headingKeys) of the collapsed headings. */
  keys: ReadonlySet<string>;
}

type FoldMeta = { toggle: number } | { reveal: number };

export const headingFoldKey = new PluginKey<FoldState>("headingFold");

const STORAGE_PREFIX = "tandem.headingFolds";

/** Drops every document's fold state (sign-out, shared browsers). */
export function forgetHeadingFolds(): void {
  storageRemovePrefix(`${STORAGE_PREFIX}:`);
}
/** Bounds what a document can leave behind in localStorage. */
const MAX_STORED = 200;

interface TopHeading {
  pos: number;
  index: number;
  level: number;
  key: string;
  node: PMNode;
}

interface Scan {
  /** Heading level per top-level block, null for non-headings. */
  levels: (number | null)[];
  /** Start position per top-level block. */
  starts: number[];
  headings: TopHeading[];
}

function scan(doc: PMNode): Scan {
  const levels: (number | null)[] = [];
  const starts: number[] = [];
  const raw: { pos: number; index: number; level: number; text: string; node: PMNode }[] = [];
  doc.forEach((node, pos, index) => {
    starts.push(pos);
    if (node.type.name === "heading") {
      const level = Number(node.attrs.level) || 1;
      levels.push(level);
      raw.push({ pos, index, level, text: node.textContent, node });
    } else {
      levels.push(null);
    }
  });
  const keys = headingKeys(raw);
  return { levels, starts, headings: raw.map((h, i) => ({ ...h, key: keys[i]! })) };
}

function layout(s: Scan, keys: ReadonlySet<string>) {
  const collapsed = new Set(s.headings.filter((h) => keys.has(h.key)).map((h) => h.index));
  return foldLayout(s.levels, (i) => collapsed.has(i));
}

/** The top-level block index containing `pos`. */
function blockAt(s: Scan, pos: number): number {
  let lo = 0;
  let hi = s.starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (s.starts[mid]! <= pos) lo = mid;
    else hi = mid - 1;
  }
  return lo;
}

/** Whether `pos` sits inside folded-away content. */
function isHidden(state: EditorState, pos: number): boolean {
  const keys = headingFoldKey.getState(state)?.keys;
  if (!keys || keys.size === 0) return false;
  const s = scan(state.doc);
  if (s.starts.length === 0) return false;
  return layout(s, keys).owner[blockAt(s, pos)] !== undefined;
}

/** Unfolds every heading hiding `pos`. */
function reveal(doc: PMNode, keys: ReadonlySet<string>, pos: number): ReadonlySet<string> {
  const s = scan(doc);
  if (s.starts.length === 0) return keys;
  const block = blockAt(s, pos);
  const next = new Set(keys);
  // Unfolding the outer heading can expose a folded inner one, so repeat.
  for (let guard = 0; guard < 16; guard++) {
    const owner = layout(s, next).owner[block];
    if (owner === undefined) break;
    const h = s.headings.find((x) => x.index === owner);
    if (!h) break;
    next.delete(h.key);
  }
  return next.size === keys.size ? keys : next;
}

/**
 * Carries folds across a document change. A local edit maps each collapsed
 * heading to its new position, so retyping a folded heading keeps it folded.
 * Remote (Yjs) changes replace the document wholesale and map nothing; those
 * fall back to matching by key. Keys that match no heading (restored from
 * storage before the document has synced) are kept for later.
 */
function carry(
  keys: ReadonlySet<string>,
  oldDoc: PMNode,
  newDoc: PMNode,
  map: (pos: number) => { pos: number; deleted: boolean },
): ReadonlySet<string> {
  const before = scan(oldDoc).headings.filter((h) => keys.has(h.key));
  if (before.length === 0) return keys;
  const after = new Map(scan(newDoc).headings.map((h) => [h.pos, h]));
  const next = new Set(keys);
  for (const h of before) {
    const m = map(h.pos);
    const moved = m.deleted ? undefined : after.get(m.pos);
    if (moved && moved.level === h.level) {
      next.delete(h.key);
      next.add(moved.key);
    }
  }
  return next;
}

function sameKeys(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const k of a) if (!b.has(k)) return false;
  return true;
}

const SVG_NS = "http://www.w3.org/2000/svg";

function chevron(): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, "svg");
  svg.setAttribute("width", "14");
  svg.setAttribute("height", "14");
  svg.setAttribute("viewBox", "0 0 16 16");
  svg.setAttribute("fill", "none");
  svg.setAttribute("stroke", "currentColor");
  svg.setAttribute("stroke-width", "1.7");
  svg.setAttribute("stroke-linecap", "round");
  svg.setAttribute("stroke-linejoin", "round");
  svg.setAttribute("aria-hidden", "true");
  const path = document.createElementNS(SVG_NS, "path");
  path.setAttribute("d", "M6 4l4 4-4 4");
  svg.appendChild(path);
  return svg;
}

function foldButton(view: EditorView, getPos: () => number | undefined, collapsed: boolean): HTMLElement {
  const btn = document.createElement("button");
  btn.type = "button";
  btn.className = "heading-fold" + (collapsed ? " collapsed" : "");
  btn.contentEditable = "false";
  btn.tabIndex = -1;
  btn.setAttribute("aria-label", collapsed ? "Expand section" : "Collapse section");
  btn.setAttribute("aria-expanded", String(!collapsed));
  btn.title = collapsed ? "Expand section" : "Collapse section";
  btn.appendChild(chevron());
  // Keep focus and selection where they are: the fold is not an edit.
  btn.addEventListener("mousedown", (e) => e.preventDefault());
  btn.addEventListener("click", (e) => {
    e.preventDefault();
    const pos = getPos();
    if (pos === undefined) return;
    toggleHeadingFold(view, pos - 1);
  });
  return btn;
}

/** Folds or unfolds the top-level heading starting at `pos`. A caret left
 * inside the newly hidden content moves to the end of the heading. */
export function toggleHeadingFold(view: EditorView, pos: number) {
  const heading = view.state.doc.nodeAt(pos);
  if (heading?.type.name !== "heading") return;
  let tr = view.state.tr.setMeta(headingFoldKey, { toggle: pos } satisfies FoldMeta);
  view.dispatch(tr);
  const { selection } = view.state;
  if (!(selection instanceof AllSelection) && isHidden(view.state, selection.head)) {
    tr = view.state.tr.setSelection(TextSelection.create(view.state.doc, pos + heading.nodeSize - 1));
    view.dispatch(tr);
  }
}

/** Unfolds whatever hides `pos` — for navigation (contents rail, find). */
export function revealPos(view: EditorView, pos: number) {
  if (!isHidden(view.state, pos)) return;
  view.dispatch(view.state.tr.setMeta(headingFoldKey, { reveal: pos } satisfies FoldMeta));
}

function decorations(state: EditorState): DecorationSet {
  const keys = headingFoldKey.getState(state)?.keys ?? new Set<string>();
  const s = scan(state.doc);
  if (s.headings.length === 0) return DecorationSet.empty;
  const { owner, collapsed } = layout(s, keys);
  const decos: Decoration[] = [];
  for (const h of s.headings) {
    if (owner[h.index] !== undefined) continue;
    const folded = collapsed.has(h.index);
    decos.push(
      Decoration.widget(h.pos + 1, (view, getPos) => foldButton(view, getPos, folded), {
        side: -1,
        key: folded ? "fold-closed" : "fold-open",
        ignoreSelection: true,
        stopEvent: () => true,
      }),
    );
    if (folded) decos.push(Decoration.node(h.pos, h.pos + h.node.nodeSize, { class: "fold-collapsed" }));
  }
  owner.forEach((o, i) => {
    if (o === undefined) return;
    const from = s.starts[i]!;
    const node = state.doc.child(i);
    decos.push(Decoration.node(from, from + node.nodeSize, { class: "fold-hidden" }));
  });
  return DecorationSet.create(state.doc, decos);
}

export function createHeadingFold(docId: string) {
  const storageKey = `${STORAGE_PREFIX}:${docId}`;
  const load = (): ReadonlySet<string> => {
    try {
      const raw: unknown = JSON.parse(storageGet(storageKey) ?? "[]");
      const all = Array.isArray(raw) ? raw.filter((k): k is string => typeof k === "string") : [];
      // Earlier builds stored plain heading text: drop it from storage.
      const keys = all.filter((k) => HASHED_KEY.test(k));
      if (keys.length !== all.length) storageSet(storageKey, JSON.stringify(keys));
      return new Set(keys);
    } catch {
      return new Set();
    }
  };

  return Extension.create({
    name: "headingFold",
    addProseMirrorPlugins() {
      return [
        new Plugin<FoldState>({
          key: headingFoldKey,
          state: {
            init: () => ({ keys: load() }),
            apply(tr, prev, oldState) {
              let keys = prev.keys;
              if (tr.docChanged && keys.size > 0) {
                keys = carry(keys, oldState.doc, tr.doc, (p) => tr.mapping.mapResult(p, 1));
              }
              const meta = tr.getMeta(headingFoldKey) as FoldMeta | undefined;
              if (meta && "toggle" in meta) {
                const h = scan(tr.doc).headings.find((x) => x.pos === meta.toggle);
                if (h) {
                  const next = new Set(keys);
                  if (next.has(h.key)) next.delete(h.key);
                  else next.add(h.key);
                  keys = next;
                }
              } else if (meta && "reveal" in meta) {
                keys = reveal(tr.doc, keys, meta.reveal);
              }
              return keys === prev.keys || sameKeys(keys, prev.keys) ? prev : { keys };
            },
          },
          // Moving the caret, or the find bar's active match, into folded
          // content unfolds it.
          appendTransaction(trs, oldState, newState) {
            const keys = headingFoldKey.getState(newState)?.keys;
            if (!keys || keys.size === 0) return null;
            let target: number | null = null;
            const sel = newState.selection;
            if (
              trs.some((t) => t.selectionSet) &&
              !trs.some((t) => t.getMeta(headingFoldKey)) &&
              !(sel instanceof AllSelection) &&
              !sel.eq(oldState.selection) &&
              isHidden(newState, sel.head)
            ) {
              target = sel.head;
            }
            const findMeta = trs.map((t) => t.getMeta(findPluginKey) as Partial<FindState> | undefined).find(Boolean);
            if (target === null && findMeta && (findMeta.active !== undefined || findMeta.query !== undefined)) {
              const f = findPluginKey.getState(newState);
              const m = f?.matches[f.active];
              if (m && isHidden(newState, m.from)) target = m.from;
            }
            if (target === null) return null;
            return newState.tr.setMeta(headingFoldKey, { reveal: target } satisfies FoldMeta);
          },
          view: () => ({
            update(view, prevState) {
              const now = headingFoldKey.getState(view.state);
              const before = headingFoldKey.getState(prevState);
              if (!now || now === before) return;
              storageSet(storageKey, JSON.stringify([...now.keys].slice(-MAX_STORED)));
            },
          }),
          props: {
            decorations,
          },
        }),
      ];
    },
  });
}
