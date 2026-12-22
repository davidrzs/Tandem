import assert from "node:assert/strict";
import { test } from "node:test";
import { createDatabase, migrateDatabase } from "@tandem/db";
import { CollectionService, DocumentService, GroupService } from "@tandem/core";
import { buildHttpServer } from "./http.js";

process.env.BETTER_AUTH_SECRET ??= "test-secret-value-at-least-16-chars-long";
process.env.DISABLE_RATE_LIMITS = "1";

function cookieHeader(res: { headers: Record<string, unknown> }): string {
  const raw = res.headers["set-cookie"];
  const list = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : [];
  return list.map((c) => c.split(";")[0]).join("; ");
}

test("1-click project link creates real account, isolates private projects via RLS, and revokes cleanly", async () => {
  const db = createDatabase("memory://");
  await migrateDatabase(db);
  const app = await buildHttpServer(db);
  await app.ready();

  try {
    // 1. Bootstrap owner in closed registration mode (proves links work in closed mode).
    const init = await app.inject({
      method: "POST",
      url: "/api/setup/init",
      payload: {
        name: "David",
        email: "david@example.com",
        password: "password123",
        registrationMode: "closed",
      },
    });
    assert.equal(init.statusCode, 200, init.body);

    const ownerLogin = await app.inject({
      method: "POST",
      url: "/api/auth/sign-in/email",
      payload: { email: "david@example.com", password: "password123" },
    });
    assert.equal(ownerLogin.statusCode, 200, ownerLogin.body);
    const ownerCookie = cookieHeader(ownerLogin);
    const ownerId = ownerLogin.json().user.id as string;

    // 2. Owner creates TWO projects: one private (defaultRole='read_write'), one to share.
    const ownerCollections = new CollectionService(db, { kind: "user", userId: ownerId });
    const privateCol = await ownerCollections.create({ name: "Private Notes", slug: "private-notes" });
    const sharedCol = await ownerCollections.create({ name: "Reliability", slug: "reliability" });

    // 3. Owner creates a 1-click link for "Prof. Müller" on ONLY the shared project.
    const created = await app.inject({
      method: "POST",
      url: `/api/projects/${sharedCol.id}/links`,
      headers: { cookie: ownerCookie },
      payload: { name: "Prof. Müller", role: "read_write" },
    });
    assert.equal(created.statusCode, 201, created.body);
    const member = created.json().member;
    assert.equal(member.name, "Prof. Müller");
    assert.equal(member.role, "read_write");
    assert.ok(member.joinUrl?.includes("/join#"), "returns a 1-click join URL");

    // 4. Prof. Müller clicks the link -> project destination to /c/:id + real Better Auth session cookie.
    const token = new URL(member.joinUrl).hash.slice(1);
    const join = (value: string) => app.inject({ method: "POST", url: "/api/join", payload: { token: value } });
    assert.equal((await join(token.split(".")[0]!)).statusCode, 404);
    assert.equal((await join(token.slice(0, -1) + (token.endsWith("a") ? "b" : "a"))).statusCode, 404);
    const joinRes = await join(token);
    assert.equal(joinRes.statusCode, 200, joinRes.body);
    assert.equal(joinRes.json().collectionId, sharedCol.id);
    assert.equal(joinRes.headers["cache-control"], "no-store");
    const guestCookie = cookieHeader(joinRes);
    assert.ok(guestCookie.length > 0, "mints a real session cookie");

    // 5. Verify session belongs to Prof. Müller's real account.
    const sess = await app.inject({
      method: "GET",
      url: "/api/auth/get-session",
      headers: { cookie: guestCookie },
    });
    assert.equal(sess.statusCode, 200);
    assert.equal(sess.json().user.name, "Prof. Müller");
    const guestId = sess.json().user.id as string;
    const groups = new GroupService(db, { kind: "user", userId: ownerId });
    const team = await groups.create(sharedCol.workspaceId, "Workspace team");
    await assert.rejects(groups.addMember(team.id, guestId), /project guests cannot join groups/);

    // 6. CRITICAL RLS CHECK: guest ONLY sees the shared project, NOT Private Notes!
    const guestCollections = new CollectionService(db, { kind: "user", userId: guestId });
    const visible = await guestCollections.list();
    assert.deepEqual(
      visible.map((c) => [c.id, c.writable]),
      [[sharedCol.id, true]],
      "guest must ONLY see the shared project, never private projects",
    );
    assert.ok(!visible.some((c) => c.id === privateCol.id));

    for (const [cookie, allowed] of [[ownerCookie, true], [guestCookie, false]] as const) {
      const mine = await app.inject({ method: "GET", url: "/trpc/workspaces.mine", headers: { cookie } });
      assert.equal(mine.statusCode, 200, mine.body);
      const workspace = mine.json().result.data.find((ws: { id: string }) => ws.id === sharedCol.workspaceId);
      assert.equal(workspace.canCreateProject, allowed);
    }
    for (const path of ["workspaces.members", "groups.list", "settings.audit"]) {
      const result = await app.inject({
        method: "GET",
        url: "/trpc/" + path + "?input=" + encodeURIComponent(JSON.stringify({ workspaceId: sharedCol.workspaceId })),
        headers: { cookie: guestCookie },
      });
      assert.equal(result.statusCode, 200, result.body);
      assert.deepEqual(result.json().result.data, []);
    }
    const denied = await app.inject({
      method: "POST",
      url: "/trpc/collections.create",
      headers: { cookie: guestCookie },
      payload: { workspaceId: sharedCol.workspaceId, name: "New project", slug: "new-project" },
    });
    assert.equal(denied.statusCode, 403, denied.body);
    assert.match(denied.json().error.message, /permission to create projects/);
    const docs = new DocumentService(db, { kind: "user", userId: guestId },
      { userId: guestId, name: "Prof. Müller", ai: false });
    const page = await docs.create({ collectionId: sharedCol.id, title: "Guest notes" });
    assert.equal(page.collectionId, sharedCol.id);

    // 7. Role downgrade read_write -> read works immediately.
    const patch = await app.inject({
      method: "PATCH",
      url: `/api/projects/${sharedCol.id}/links/${encodeURIComponent(guestId)}`,
      headers: { cookie: ownerCookie },
      payload: { role: "read" },
    });
    assert.equal(patch.statusCode, 200);
    const visibleReadOnly = await guestCollections.list();
    assert.deepEqual(
      visibleReadOnly.map((c) => [c.id, c.writable]),
      [[sharedCol.id, false]],
    );

    // 8. Revoking removes access, invalidates the link, and terminates the guest session.
    const del = await app.inject({
      method: "DELETE",
      url: `/api/projects/${sharedCol.id}/links/${encodeURIComponent(guestId)}`,
      headers: { cookie: ownerCookie },
    });
    assert.equal(del.statusCode, 200);

    const afterRevoke = await join(token);
    assert.equal(afterRevoke.statusCode, 404, "revoked link stops working immediately");

    const sessAfter = await app.inject({
      method: "GET",
      url: "/api/auth/get-session",
      headers: { cookie: guestCookie },
    });
    assert.equal(sessAfter.json(), null, "guest session terminated on revoke");
  } finally {
    await app.close();
    await db.$dispose();
  }
});
