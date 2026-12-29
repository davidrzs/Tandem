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
    return n === 0 ? base : `${base}#${n}`;
  });
}
