import assert from "node:assert/strict";
import { test } from "node:test";
import { foldLayout, headingKeys } from "./heading-fold-layout.js";

const H = (n: number) => n;
const P = null;

test("a collapsed heading hides blocks up to the next heading of its level", () => {
  // H2 p H3 p H2 p
  const { owner, collapsed } = foldLayout([H(2), P, H(3), P, H(2), P], (i) => i === 0);
  assert.deepEqual(owner, [undefined, 0, 0, 0, undefined, undefined]);
  assert.deepEqual([...collapsed], [0]);
});

test("a collapsed subheading hides only its own section", () => {
  const { owner } = foldLayout([H(2), P, H(3), P, H(3), P, H(2)], (i) => i === 2);
  assert.deepEqual(owner, [undefined, undefined, undefined, 2, undefined, undefined, undefined]);
});

test("a higher-level heading ends the fold", () => {
  const { owner } = foldLayout([H(2), P, H(1), P], (i) => i === 0);
  assert.deepEqual(owner, [undefined, 0, undefined, undefined]);
});

test("the last section folds to the end of the document", () => {
  const { owner } = foldLayout([P, H(1), P, P], (i) => i === 1);
  assert.deepEqual(owner, [undefined, undefined, 1, 1]);
});

test("a folded heading inside a fold is hidden, not listed as collapsed", () => {
  const { owner, collapsed } = foldLayout([H(1), H(2), P, H(1)], (i) => i === 0 || i === 1);
  assert.deepEqual(owner, [undefined, 0, 0, undefined]);
  assert.deepEqual([...collapsed], [0]);
});

test("repeated headings get distinct keys", () => {
  assert.deepEqual(
    headingKeys([
      { level: 3, text: "Notes" },
      { level: 2, text: "Notes" },
      { level: 3, text: "Notes" },
    ]),
    ["3:Notes", "2:Notes", "3:Notes#1"],
  );
});
