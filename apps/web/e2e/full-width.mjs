// The document menu's "Full width" switch: the column fills the pane, the
// choice survives a reload (per document, on this device), and "Standard
// width" brings the column back. Needs web+api (run.sh).
import { chromium } from "playwright";
import { signUp, createCollection, newDocument } from "./_helpers.mjs";

const browser = await chromium.launch();
const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
const errors = [];
page.on("pageerror", (e) => errors.push(String(e)));
const shots = process.env.E2E_SHOTS;

const textWidth = () => page.locator(".doc-body").evaluate((el) => el.getBoundingClientRect().width);
const menu = async (name) => {
  await page.getByTitle("Document actions").click();
  await page.getByRole("menuitem", { name }).click();
};

try {
  await signUp(page, "Width User");
  const c = `Width ${Date.now()}`;
  await createCollection(page, c);
  await newDocument(page, c);
  await page.fill(".title-input[contenteditable=true]", "Research Updates");
  await page.click(".doc-body");
  await page.keyboard.type("## 29.12.2026");
  await page.keyboard.press("Enter");
  await page.keyboard.insertText(
    "Quick update from my side. Was knocked out with the flu over Christmas so this one is a bit shorter than usual.",
  );
  await page.waitForTimeout(500);
  if (shots) await page.screenshot({ path: `${shots}/width-standard.png` });

  const standard = await textWidth();
  if (standard > 720) throw new Error(`standard column should be narrow, got ${standard}px`);

  await menu("Full width");
  const full = await textWidth();
  if (full < standard + 200) throw new Error(`full width should widen the column (${standard} → ${full})`);
  if (shots) await page.screenshot({ path: `${shots}/width-full.png` });

  await page.reload();
  await page.waitForSelector(".doc-body");
  if ((await textWidth()) < standard + 200) throw new Error("full width should survive a reload");

  await menu("Standard width");
  if (Math.abs((await textWidth()) - standard) > 2) throw new Error("standard width should restore the column");

  if (errors.length) throw new Error(`page errors: ${errors.join(" | ")}`);
  console.log("FULL WIDTH PASS — widens the column, persists per document, switches back");
} finally {
  await browser.close();
}
