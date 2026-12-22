// Cross-user realtime collaboration via an invite: Alice creates a doc and
// invites Bob into her workspace; Bob accepts, opens the doc, and edits sync
// live in both directions. Assumes web (5173) + api (3001) running (run.sh).
import { chromium } from "playwright";
import { signUp as signUpPage, createCollection, newDocument } from "./_helpers.mjs";

const stamp = Date.now();
const collectionName = `Shared ${stamp}`;
const title = `Doc ${stamp}`;
const browser = await chromium.launch();
const errors = [];

async function signUp(ctx, label, name) {
  const page = await ctx.newPage();
  page.on("pageerror", (e) => errors.push(`${label}: ${e}`));
  page.on("console", (m) => m.type() === "error" && errors.push(`${label}: ${m.text()}`));
  await signUpPage(page, name);
  return page;
}

try {
  // Alice: sign up, create a collection + document, type into it.
  const a = await signUp(await browser.newContext(), "Alice", "Alice");
  await createCollection(a, collectionName);
  await newDocument(a, collectionName);
  await a.fill(".title-input[contenteditable=true]", title);
  await a.click(".doc-body");
  await a.type(".doc-body", "Hello from Alice.");
  await a.waitForTimeout(800);

  // Alice generates an invite link from the People modal.
  await a.locator(".ws-button").click();
  await a.getByRole("menuitem", { name: /People/ }).click();
  await a.getByRole("button", { name: "Create invite link" }).click();
  await a.waitForSelector(".invite-link");
  const inviteUrl = await a.inputValue(".invite-link");
  if (!inviteUrl.includes("/invite?token=")) throw new Error(`bad invite url: ${inviteUrl}`);

  // Bob: a different user. Accept the invite, switch to Alice's workspace, open the doc.
  const b = await signUp(await browser.newContext(), "Bob", "Bob");
  await b.goto(inviteUrl);
  await b.waitForSelector(".sidebar");
  await b.locator(".ws-button").click();
  await b.getByRole("menuitem", { name: "Alice workspace" }).click();
  await b.locator(".collection-row").getByText(collectionName, { exact: true }).click();
  await b.locator(".sidebar").getByText(title, { exact: true }).click();
  await b.waitForSelector(".doc-body");

  // Bob sees Alice's text live.
  await b.waitForFunction(
    () => document.querySelector(".doc-body")?.textContent?.includes("Hello from Alice."),
    { timeout: 10000 },
  );

  // Bob appends; Alice sees it live (bidirectional, cross-user).
  await b.click(".doc-body");
  await b.keyboard.press("End");
  await b.type(".doc-body", " And hi from Bob.");
  await a.waitForFunction(
    () => document.querySelector(".doc-body")?.textContent?.includes("And hi from Bob."),
    { timeout: 10000 },
  );

  if (errors.length) throw new Error(`page errors: ${errors.join(" | ")}`);
  console.log("COLLAB PASS — two users collaborate live after an invite (cross-workspace sharing)");
} finally {
  await browser.close();
}
