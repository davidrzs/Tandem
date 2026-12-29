/**
 * The pure part of collapsible headings, over the document's top-level
 * blocks: which heading hides which block, and how headings are named so a
 * fold survives reloads.
 */

export interface FoldLayout {
  /** For each hidden block, the index of the visible collapsed heading that
   * hides it; undefined for visible blocks. */
  owner: (number | undefined)[];
  /** Visible headings that are collapsed (folded headings inside another
   * fold are hidden, not listed). */
  collapsed: Set<number>;
}

/**
 * `levels[i]` is block i's heading level, or null when it's not a heading. A
 * collapsed heading hides every following block up to the next heading of
 * the same or a higher level (a smaller number), or the end of the document.
 */
export function foldLayout(levels: (number | null)[], isCollapsed: (i: number) => boolean): FoldLayout {
  const owner: (number | undefined)[] = new Array(levels.length).fill(undefined);
  const collapsed = new Set<number>();
  let fold: { at: number; level: number } | null = null;
  levels.forEach((level, i) => {
    if (fold && level !== null && level <= fold.level) fold = null;
    if (fold) {
      owner[i] = fold.at;
      return;
    }
    if (level !== null && isCollapsed(i)) {
      fold = { at: i, level };
      collapsed.add(i);
    }
  });
  return { owner, collapsed };
}

/** A stable name per heading: level and text, with an occurrence suffix
 * when the same heading repeats. */
export function headingKeys(headings: { level: number; text: string }[]): string[] {
  const seen = new Map<string, number>();
  return headings.map((h) => {
    const base = `${h.level}:${h.text}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    return hashKey(n === 0 ? base : `${base}#${n}`);
  });
}

/** A stored key: 14 hex digits. */
export const HASHED_KEY = /^[0-9a-f]{14}$/;

/**
 * cyrb53, a fast 53-bit string hash, as 14 hex digits. Fold state lives in
 * localStorage, which outlasts the session; hashing keeps heading text out of
 * it. Not a security boundary (short headings can be guessed), just no
 * document content lying around in plain text.
 */
export function hashKey(s: string): string {
  let h1 = 0xdeadbeef;
  let h2 = 0x41c6ce57;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 2654435761);
    h2 = Math.imul(h2 ^ c, 1597334677);
  }
  h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
  h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
  const n = 4294967296 * (2097151 & h2) + (h1 >>> 0);
  return n.toString(16).padStart(14, "0");
}
