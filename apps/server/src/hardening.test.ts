import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { WorkspaceService } from "@tandem/core";
import {
  createDatabase,
  migrateDatabase,
  SYSTEM,
  user,
  userSettings,
  workspaceMembers,
} from "@tandem/db";
import { eq } from "drizzle-orm";
import { buildHttpServer, mcpAccessError, trustProxyFrom } from "./http.js";
import { mintImageUploadToken, readImageBytes } from "./images.js";
import { createServices } from "./services.js";

process.env.BETTER_AUTH_SECRET ??= "test-secret-value-at-least-16-chars-long";

test("production boot fails fast when public URLs are missing", async () => {
  const saved = {
    NODE_ENV: process.env.NODE_ENV,
    BETTER_AUTH_URL: process.env.BETTER_AUTH_URL,
    WEB_ORIGIN: process.env.WEB_ORIGIN,
  };
  try {
    process.env.NODE_ENV = "production";
    delete process.env.BETTER_AUTH_URL;
    delete process.env.WEB_ORIGIN;
    await assert.rejects(() => buildHttpServer(), /BETTER_AUTH_URL must be set/);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k as keyof typeof saved];
      else process.env[k as keyof typeof saved] = v;
    }
  }
});

test("sign-in attempts are rate limited per IP", async () => {
  const db = createDatabase("memory://");
  await migrateDatabase(db);
  const app = await buildHttpServer(db);
  try {
    await app.ready();
    let limited = false;
    for (let i = 0; i < 21; i++) {
      const res = await app.inject({
        method: "POST",
        url: "/api/auth/sign-in/email",
        payload: { email: "guess@x.com", password: `wrong-${i}` },
      });
      if (res.statusCode === 429) {
        limited = true;
        assert.ok(i >= 19, `not limited too early (attempt ${i + 1})`);
        break;
      }
      assert.ok(res.statusCode < 500, `no server error (got ${res.statusCode})`);
    }
    assert.ok(limited, "the 21st attempt within a minute is refused");
  } finally {
    await app.close();
    await db.$dispose();
  }
});

test("behind a proxy, rate limits are per client IP, not per proxy", async () => {
  const db = createDatabase("memory://");
  await migrateDatabase(db);
  const app = await buildHttpServer(db);
  try {
    await app.ready();
    // Every request arrives from the same proxy address (inject's 127.0.0.1).
    const attempt = (client: string, i: number) =>
      app.inject({
        method: "POST",
        url: "/api/auth/request-password-reset",
        headers: { "x-forwarded-for": client },
        payload: { email: `who-${i}@x.com` },
      });
    for (let i = 0; i < 5; i++) await attempt("203.0.113.1", i);
    assert.equal((await attempt("203.0.113.1", 5)).statusCode, 429, "client A is limited");
    assert.notEqual((await attempt("203.0.113.2", 6)).statusCode, 429, "client B is not");
  } finally {
    await app.close();
    await db.$dispose();
  }
});

test("a client reaching the app directly cannot pick its IP with X-Forwarded-For", async () => {
  const db = createDatabase("memory://");
  await migrateDatabase(db);
  const app = await buildHttpServer(db);
  try {
    await app.ready();
    // Not from a private network, so not a trusted proxy: the header is ignored
    // and every attempt counts against the real address.
    const attempt = (claimed: string, i: number) =>
      app.inject({
        method: "POST",
        url: "/api/auth/request-password-reset",
        remoteAddress: "198.51.100.7",
        headers: { "x-forwarded-for": claimed },
        payload: { email: `spoof-${i}@x.com` },
      });
    for (let i = 0; i < 5; i++) await attempt(`203.0.113.${i + 10}`, i);
    assert.equal((await attempt("203.0.113.99", 5)).statusCode, 429);
  } finally {
    await app.close();
    await db.$dispose();
  }
});

test("TRUST_PROXY lists trusted proxies; hop counts read as the private-network default", () => {
  const privateNets = "loopback,linklocal,uniquelocal";
  assert.equal(trustProxyFrom(undefined), privateNets);
  assert.equal(trustProxyFrom(""), privateNets);
  assert.equal(trustProxyFrom("0"), false);
  assert.equal(trustProxyFrom("false"), false);
  assert.equal(trustProxyFrom("10.0.0.2, 10.0.0.3"), "10.0.0.2, 10.0.0.3");
  assert.equal(trustProxyFrom("2"), privateNets);
});

test("sign-up attempts are rate limited per IP", async () => {
  const db = createDatabase("memory://");
  await migrateDatabase(db);
  const app = await buildHttpServer(db);
  try {
    await app.ready();
    let limited = false;
    for (let i = 0; i < 11; i++) {
      const res = await app.inject({
        method: "POST",
        url: "/api/auth/sign-up/email",
        payload: { name: `U${i}`, email: `u${i}@x.com`, password: "password123" },
      });
      if (res.statusCode === 429) {
        limited = true;
        assert.ok(i >= 9, `not limited too early (attempt ${i + 1})`);
        break;
      }
      assert.ok(res.statusCode < 500, `no server error (got ${res.statusCode})`);
    }
    assert.ok(limited, "the 11th sign-up within a minute is refused");
  } finally {
    await app.close();
    await db.$dispose();
  }
});

test("mcpAccessError: missing, banned, and switched-off accounts are refused", async () => {
  const db = createDatabase("memory://");
  await migrateDatabase(db);
  try {
    assert.match((await mcpAccessError(db, "ghost"))!, /no longer exists/);

    await db.insert(user).values({
      id: "u-ok",
      name: "Ok",
      email: "ok@x.com",
      updatedAt: new Date(),
    });
    assert.equal(await mcpAccessError(db, "u-ok"), null, "healthy account allowed");

    await db.insert(user).values({
      id: "u-banned",
      name: "Banned",
      email: "banned@x.com",
      banned: true,
      updatedAt: new Date(),
    });
    assert.match((await mcpAccessError(db, "u-banned"))!, /banned/);

    await db.insert(userSettings).values({ userId: "u-ok", mcpEnabled: false });
    assert.match((await mcpAccessError(db, "u-ok"))!, /turned off/);
  } finally {
    await db.$dispose();
  }
});

test("/mcp body limit fits base64 image uploads but caps runaway payloads", async () => {
  const db = createDatabase("memory://");
  await migrateDatabase(db);
  const app = await buildHttpServer(db);
  try {
    await app.ready();
    const rpc = (filler: number) =>
      JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: {
          name: "upload_image",
          arguments: { data: "A".repeat(filler), mime: "image/png" },
        },
      });
    // 2MiB: over Fastify's 1MiB default (lifted for this route), so the
    // parser accepts it and auth is what rejects the request.
    const parsed = await app.inject({
      method: "POST",
      url: "/mcp",
      headers: { "content-type": "application/json" },
      payload: rpc(2 * 1024 * 1024),
    });
    assert.equal(parsed.statusCode, 401);
    // Over the MCP body limit: refused before anything else runs.
    const oversized = await app.inject({
      method: "POST",
      url: "/mcp",
      headers: { "content-type": "application/json" },
      payload: rpc(6 * 1024 * 1024),
    });
    assert.equal(oversized.statusCode, 413);
  } finally {
    await app.close();
    await db.$dispose();
  }
});

test("/mcp OAuth challenge uses the configured public HTTPS origin", async () => {
  const savedAuthUrl = process.env.BETTER_AUTH_URL;
  process.env.BETTER_AUTH_URL = "https://tandem.example";
  const db = createDatabase("memory://");
  await migrateDatabase(db);
  const app = await buildHttpServer(db);
  try {
    await app.ready();
    const response = await app.inject({
      method: "POST",
      url: "/mcp",
      headers: { "content-type": "application/json" },
      payload: { jsonrpc: "2.0", id: 1, method: "tools/list", params: {} },
    });

    assert.equal(response.statusCode, 401);
    assert.equal(
      response.headers["www-authenticate"],
      'Bearer resource_metadata="https://tandem.example/.well-known/oauth-protected-resource"',
    );

    for (const metaPath of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
    ]) {
      const metaRes = await app.inject({ method: "GET", url: metaPath });
      assert.equal(metaRes.statusCode, 200, metaPath);
      const meta = metaRes.json();
      assert.equal(meta.resource, "https://tandem.example/mcp", metaPath);
      assert.deepEqual(meta.authorization_servers, ["https://tandem.example"], metaPath);
    }

    for (const method of ["GET", "DELETE"] as const) {
      const res = await app.inject({ method, url: "/mcp" });
      assert.equal(res.statusCode, 405, method);
      assert.equal(res.headers.allow, "POST", method);
    }
  } finally {
    await app.close();
    await db.$dispose();
    if (savedAuthUrl === undefined) delete process.env.BETTER_AUTH_URL;
    else process.env.BETTER_AUTH_URL = savedAuthUrl;
  }
});

test("direct image upload: token-gated, mime-checked, bytes land on disk", async () => {
  const db = createDatabase("memory://");
  await migrateDatabase(db);
  const savedUploads = process.env.UPLOADS_DIR;
  const uploadsTmp = await mkdtemp(join(tmpdir(), "tandem-upload-"));
  process.env.UPLOADS_DIR = uploadsTmp;
  const app = await buildHttpServer(db);
  const secret = process.env.BETTER_AUTH_SECRET!;
  try {
    await app.ready();
    await db.insert(user).values({
      id: "up1",
      name: "Uploader",
      email: "uploader@x.com",
      updatedAt: new Date(),
    });
    const ws = await new WorkspaceService(db, SYSTEM).provisionForUser("up1", {
      name: "Up",
      slug: "up",
    });

    const png = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64",
    );
    // The file is the ONLY part: alt rides in the token, because a multipart
    // field that trails the file is silently dropped whenever the parser
    // finishes the file stream before reaching it.
    const boundary = "----tandem-test-boundary";
    const multipart = (mime: string) =>
      Buffer.concat([
        Buffer.from(
          `--${boundary}\r\ncontent-disposition: form-data; name="file"; filename="dot.png"\r\n` +
            `content-type: ${mime}\r\n\r\n`,
        ),
        png,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]);
    const post = (token: string | null, mime = "image/png") =>
      app.inject({
        method: "POST",
        url: "/api/images/upload",
        headers: {
          "content-type": `multipart/form-data; boundary=${boundary}`,
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        payload: multipart(mime),
      });

    // No token / garbage / tampered signature / expired: all refused.
    assert.equal((await post(null)).statusCode, 401);
    assert.equal((await post("garbage")).statusCode, 401);
    const { token } = mintImageUploadToken(secret, {
      userId: "up1",
      workspaceId: ws.id,
      alt: "tiny [dot]\non disk",
    });
    const [payload64, sig] = token.split(".");
    assert.equal((await post(`${payload64}.${sig!.slice(0, -2)}xx`)).statusCode, 401);
    const stale = Buffer.from(
      JSON.stringify({ u: "up1", w: ws.id, a: "", exp: Date.now() - 1000 }),
    ).toString("base64url");
    const staleToken = `${stale}.${createHmac("sha256", secret).update(stale).digest("base64url")}`;
    assert.equal((await post(staleToken)).statusCode, 401);

    // Wrong content type is refused even with a valid token.
    assert.equal((await post(token, "image/svg+xml")).statusCode, 415);

    // Valid token: bytes land on disk, metadata is workspace-scoped, and the
    // response carries the embeddable snippet with the token's alt text
    // (brackets and newlines stripped so the snippet stays one markdown node).
    const ok = await post(token);
    assert.equal(ok.statusCode, 200);
    const img = ok.json();
    assert.equal(img.url, `/api/images/${img.id}`);
    assert.equal(img.markdown, `![tiny dot on disk](/api/images/${img.id})`);
    assert.deepEqual(await readImageBytes(img.id), png);
    const services = createServices(db, { kind: "user", userId: "up1" });
    const row = await services.images.get(img.id);
    assert.equal(row?.workspaceId, ws.id);
    assert.equal(row?.uploadedBy, "up1");

    // Membership lost since the mint: a clean 403, not a failed insert.
    await db.delete(workspaceMembers).where(eq(workspaceMembers.userId, "up1"));
    assert.equal((await post(token)).statusCode, 403);
    await db.insert(workspaceMembers).values({ workspaceId: ws.id, userId: "up1", role: "owner" });

    // The per-user MCP kill switch severs direct uploads too.
    await db.insert(userSettings).values({ userId: "up1", mcpEnabled: false });
    assert.equal((await post(token)).statusCode, 403);
  } finally {
    await app.close();
    await db.$dispose();
    if (savedUploads === undefined) delete process.env.UPLOADS_DIR;
    else process.env.UPLOADS_DIR = savedUploads;
    await rm(uploadsTmp, { recursive: true, force: true });
  }
});
