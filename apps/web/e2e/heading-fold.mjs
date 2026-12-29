// Collapsible headings: a chevron in the left margin folds a heading's
// section (subheadings included) and unfolds it again; folding an H3 hides
// only its own section; the fold survives a reload; the contents rail unfolds
// a section to reach a heading inside it. Needs web+api (run.sh).
import { chromium } from "playwright";
import { signUp, createCollection, newDocument } from "./_helpers.mjs";

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1600, height: 900 } });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
const shots = process.env.E2E_SHOTS;

const visible = (text) => page.locator(".doc-body p", { hasText: text }).isVisible();
const heading = (tag, text) => page.locator(`.doc-body > ${tag}`, { hasText: text });
const expectVisible = async (text, want) => {
  const got = await visible(text);
  if (got !== want) throw new Error(`"${text}" should be ${want ? "visible" : "hidden"}`);
};

try {
  await signUp(page, "Fold User");
  const c = `Fold ${Date.now()}`;
  await createCollection(page, c);
  await newDocument(page, c);
  await page.fill(".title-input[contenteditable=true]", "Research Updates");
  const pm = ".doc-body";
  await page.click(pm);

  for (const line of [
    "## 29.12.2026",
    "Hi Elliott",
    "### Research Quality",
    "Most of my time went into this.",
    "### Next Steps",
    "Write the paper.",
    "## 15.12.2026",
    "Older update.",
  ]) {
    await page.type(pm, line);
    await page.keyboard.press("Enter");
  }
  // Leave the caret in the last section so folding the first doesn't move it.
  await page.keyboard.type("Tail");

  const h2 = heading("h2", "29.12.2026");
  await h2.hover();
  const chevron = h2.locator(".heading-fold");
  await chevron.waitFor({ state: "visible" });
  if (shots) await page.screenshot({ path: `${shots}/fold-hover.png` });

  // Fold the H2: its text and both subsections go, the next H2 stays.
  await chevron.click();
  await expectVisible("Hi Elliott", false);
  await expectVisible("Most of my time", false);
  if (await heading("h3", "Research Quality").isVisible()) throw new Error("H3 should be folded away");
  await expectVisible("Older update.", true);
  if (shots) await page.screenshot({ path: `${shots}/fold-collapsed.png` });

  // The fold is reader state: the document is unchanged.
  const md = await page.evaluate(() => document.querySelector(".doc-body").textContent);
  if (!md.includes("Hi Elliott")) throw new Error("folding must not delete content");

  // It survives a reload.
  await page.reload();
  await page.waitForSelector(".doc-body h2");
  await page.waitForTimeout(800);
  await expectVisible("Hi Elliott", false);

  // Unfold, then fold just one subsection.
  await heading("h2", "29.12.2026").locator(".heading-fold").click();
  await expectVisible("Hi Elliott", true);
  const h3 = heading("h3", "Research Quality");
  await h3.hover();
  await h3.locator(".heading-fold").click();
  await expectVisible("Most of my time", false);
  await expectVisible("Hi Elliott", true);
  await expectVisible("Write the paper.", true);
  if (shots) await page.screenshot({ path: `${shots}/fold-subheading.png` });

  // The contents rail unfolds a section to reach a heading inside it.
  await heading("h2", "29.12.2026").hover();
  await heading("h2", "29.12.2026").locator(".heading-fold").click();
  await page.getByTitle("Document actions").click();
  await page.getByRole("menuitem", { name: "Show outline" }).click();
  await page.click(".toc-entry:has-text('Next Steps')");
  await expectVisible("Write the paper.", true);

  // Fold state keeps no heading text in storage, and sign-out drops it.
  const stored = () =>
    page.evaluate(() =>
      Object.keys(localStorage)
        .filter((k) => k.startsWith("tandem.headingFolds:"))
        .map((k) => localStorage.getItem(k))
        .join(""),
    );
  const before = await stored();
  if (!before || before === "[]") throw new Error("expected stored fold state");
  if (/Research|29\.12/.test(before)) throw new Error(`heading text leaked into storage: ${before}`);
  await page.getByRole("button", { name: "Sign out" }).click();
  await page.waitForSelector(".auth-card");
  if (await stored()) throw new Error("sign-out should drop fold state");

  if (errors.length) throw new Error(`page errors: ${errors.join(" | ")}`);
  console.log("HEADING FOLD PASS — folds sections and subsections, persists hashed, unfolds from the rail, sign-out forgets");
} finally {
  await browser.close();
}
