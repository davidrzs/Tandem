import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { and, eq, ne } from "drizzle-orm";
import { fromNodeHeaders } from "better-auth/node";
import {
  collectionPermissions,
  collections,
  projectAccessLinks,
  session as sessionTable,
  user as userTable,
  workspaceMembers,
  type Database,
} from "@tandem/db";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Auth } from "./auth.js";

/** Internal signed header stamped only when provisioning a real Better Auth
 * user account for a 1-click project share link. */
export const PROJECT_LINK_PROVISION_HEADER = "x-tandem-project-link-provision";

function slugPart(name: string): string {
  const s = name
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/(^-|-$)/g, "");
  return s || "guest";
}

function hmac(secret: string, input: string): string {
  return createHmac("sha256", secret).update(input).digest("base64url");
}

export function provisionProof(secret: string, email: string): string {
  return hmac(secret, `project-link-provision:${email.toLowerCase()}`);
}

export function verifyProvisionProof(
  secret: string,
  email: string,
  proof: string | null | undefined,
): boolean {
  if (!proof) return false;
  const expected = Buffer.from(provisionProof(secret, email));
  const given = Buffer.from(proof);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

function derivedPassword(secret: string, email: string): string {
  return hmac(secret, `project-link-pw:${email.toLowerCase()}`);
}

function mintToken(): string {
  return randomBytes(20).toString("base64url");
}

export interface ProjectShareMember {
  userId: string;
  name: string;
  email: string;
  role: "read" | "read_write";
  joinUrl: string | null;
  createdAt: string;
}

/** Verify the caller is an owner or admin of the collection's workspace. */
async function assertCanManageProject(
  db: Database,
  actorUserId: string,
  collectionId: string,
): Promise<{ workspaceId: string } | null> {
  const [col] = await db
    .select({ workspaceId: collections.workspaceId })
    .from(collections)
    .where(eq(collections.id, collectionId));
  if (!col) return null;
  const [member] = await db
    .select({ role: workspaceMembers.role })
    .from(workspaceMembers)
    .where(
      and(
        eq(workspaceMembers.workspaceId, col.workspaceId),
        eq(workspaceMembers.userId, actorUserId),
      ),
    );
  if (!member || (member.role !== "owner" && member.role !== "admin")) return null;
  return { workspaceId: col.workspaceId };
}

function forwardCookies(from: Response, reply: FastifyReply) {
  const cookies =
    typeof from.headers.getSetCookie === "function"
      ? from.headers.getSetCookie()
      : from.headers.get("set-cookie")
        ? [from.headers.get("set-cookie")!]
        : [];
  if (cookies.length > 0) {
    reply.header("set-cookie", cookies);
  }
}

/**
 * Simple whole-project sharing with personal 1-click links backed by real
 * Better Auth user accounts:
 *
 * - `GET    /api/projects/:collectionId/links`          list people shared on a project
 * - `POST   /api/projects/:collectionId/links`          add person (creates real account if new) + return 1-click join URL
 * - `PATCH  /api/projects/:collectionId/links/:userId`  update role (`read` | `read_write`)
 * - `DELETE /api/projects/:collectionId/links/:userId`  revoke project access + link (+ drop guest session if no projects remain)
 * - `POST   /api/join`                           1-click sign-in -> real session cookie -> redirect to `/c/:collectionId`
 */
export async function registerProjectLinkRoutes(
  app: FastifyInstance,
  db: Database,
  auth: Auth,
  opts: { secret: string; publicUrl: string; disconnectUser: (userId: string) => void },
) {
  // The database holds a random identifier, never the complete credential.
  // Keep it out of HTTP access logs, including those of upstream proxies.
  const signature = (id: string) => hmac(opts.secret, "project-join:" + id);
  const joinUrlFor = (id: string) => new URL("/join#" + id + "." + signature(id), opts.publicUrl).href;
  app.addHook("onSend", async (req, reply, payload) => {
    if (req.url.startsWith("/api/projects/") || req.url.startsWith("/api/join")) {
      reply.header("Cache-Control", "no-store");
    }
    return payload;
  });

  const sessionUserId = async (req: FastifyRequest): Promise<string | null> => {
    const s = await auth.api.getSession({ headers: fromNodeHeaders(req.headers) });
    return s?.user.id ?? null;
  };

  // List everyone explicitly shared on this project.
  app.get("/api/projects/:collectionId/links", async (req, reply) => {
    const uid = await sessionUserId(req);
    if (!uid) return reply.code(401).send({ error: "unauthorized" });
    const { collectionId } = req.params as { collectionId: string };
    const allowed = await assertCanManageProject(db, uid, collectionId);
    if (!allowed) return reply.code(403).send({ error: "forbidden" });

    const grants = await db
      .select({
        userId: collectionPermissions.principalId,
        role: collectionPermissions.role,
        name: userTable.name,
        email: userTable.email,
        createdAt: userTable.createdAt,
      })
      .from(collectionPermissions)
      .innerJoin(userTable, eq(userTable.id, collectionPermissions.principalId))
      .where(
        and(
          eq(collectionPermissions.collectionId, collectionId),
          eq(collectionPermissions.principalType, "user"),
        ),
      );

    const links = await db
      .select({ userId: projectAccessLinks.userId, token: projectAccessLinks.token })
      .from(projectAccessLinks)
      .where(eq(projectAccessLinks.collectionId, collectionId));
    const tokenByUser = new Map(links.map((l) => [l.userId, l.token]));

    const items: ProjectShareMember[] = grants.map((g) => {
      const tok = tokenByUser.get(g.userId);
      return {
        userId: g.userId,
        name: g.name,
        email: g.email,
        role: g.role === "read" ? "read" : "read_write",
        joinUrl: tok ? joinUrlFor(tok) : null,
        createdAt: g.createdAt.toISOString(),
      };
    });
    return { members: items };
  });

  // Add a person to this project: creates a real Better Auth account if new,
  // grants explicit collection access, and returns a personal 1-click join link.
  app.post(
    "/api/projects/:collectionId/links",
    { config: { rateLimit: { max: 40, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const uid = await sessionUserId(req);
      if (!uid) return reply.code(401).send({ error: "unauthorized" });
      const { collectionId } = req.params as { collectionId: string };
      const allowed = await assertCanManageProject(db, uid, collectionId);
      if (!allowed) return reply.code(403).send({ error: "forbidden" });

      const body = (req.body ?? {}) as {
        name?: string;
        email?: string;
        role?: string;
      };
      const name = (body.name ?? "").trim();
      const rawEmail = (body.email ?? "").trim().toLowerCase();
      const role: "read" | "read_write" = body.role === "read" ? "read" : "read_write";
      if (!name) return reply.code(400).send({ error: "Name is required" });
      if (rawEmail && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(rawEmail)) {
        return reply.code(400).send({ error: "Invalid email address" });
      }

      // Reuse an existing account when the email already exists; otherwise
      // provision a fresh real Better Auth user account.
      let targetUser: { id: string; name: string; email: string } | undefined;
      if (rawEmail) {
        const [found] = await db
          .select({ id: userTable.id, name: userTable.name, email: userTable.email })
          .from(userTable)
          .where(eq(userTable.email, rawEmail));
        targetUser = found;
      }

      let isNewlyProvisioned = false;
      if (!targetUser) {
        const email =
          rawEmail || `${slugPart(name)}-${randomBytes(3).toString("hex")}@tandem.local`;
        const password = derivedPassword(opts.secret, email);
        const created = await auth.api.signUpEmail({
          body: { name, email, password },
          headers: new Headers({
            [PROJECT_LINK_PROVISION_HEADER]: provisionProof(opts.secret, email),
          }),
        });
        targetUser = {
          id: created.user.id,
          name: created.user.name,
          email: created.user.email,
        };
        isNewlyProvisioned = true;
      }

      // Add to workspace as 'guest' only if not already a member/admin/owner.
      // Guests never inherit default_role on unshared collections.
      await db
        .insert(workspaceMembers)
        .values({ workspaceId: allowed.workspaceId, userId: targetUser.id, role: "guest" })
        .onConflictDoNothing();

      // Grant explicit access to this single project (upsert role).
      await db
        .insert(collectionPermissions)
        .values({
          collectionId,
          principalType: "user",
          principalId: targetUser.id,
          role,
        })
        .onConflictDoUpdate({
          target: [
            collectionPermissions.collectionId,
            collectionPermissions.principalType,
            collectionPermissions.principalId,
          ],
          set: { role },
        });

      // Reuse or create the personal 1-click link for link-provisioned accounts
      // (existing password-based workspace users can still get a link only if
      // newly provisioned here or if they already had a link).
      let [link] = await db
        .select({ token: projectAccessLinks.token })
        .from(projectAccessLinks)
        .where(
          and(
            eq(projectAccessLinks.collectionId, collectionId),
            eq(projectAccessLinks.userId, targetUser.id),
          ),
        );

      if (!link && isNewlyProvisioned) {
        const token = mintToken();
        await db.insert(projectAccessLinks).values({
          collectionId,
          workspaceId: allowed.workspaceId,
          userId: targetUser.id,
          token,
          createdBy: uid,
        });
        link = { token };
      }

      return reply.code(201).send({
        member: {
          userId: targetUser.id,
          name: targetUser.name,
          email: targetUser.email,
          role,
          joinUrl: link ? joinUrlFor(link.token) : null,
          createdAt: new Date().toISOString(),
        } satisfies ProjectShareMember,
      });
    },
  );

  // Update a shared person's role (`read` | `read_write`) on this project.
  app.patch("/api/projects/:collectionId/links/:userId", async (req, reply) => {
    const uid = await sessionUserId(req);
    if (!uid) return reply.code(401).send({ error: "unauthorized" });
    const { collectionId, userId } = req.params as { collectionId: string; userId: string };
    const allowed = await assertCanManageProject(db, uid, collectionId);
    if (!allowed) return reply.code(403).send({ error: "forbidden" });

    const role = (req.body as { role?: string } | null)?.role;
    if (role !== "read" && role !== "read_write") {
      return reply.code(400).send({ error: "role must be 'read' or 'read_write'" });
    }
    await db
      .update(collectionPermissions)
      .set({ role })
      .where(
        and(
          eq(collectionPermissions.collectionId, collectionId),
          eq(collectionPermissions.principalType, "user"),
          eq(collectionPermissions.principalId, userId),
        ),
      );
    return { ok: true };
  });

  // Revoke a person's access to this project and invalidate their link.
  app.delete("/api/projects/:collectionId/links/:userId", async (req, reply) => {
    const uid = await sessionUserId(req);
    if (!uid) return reply.code(401).send({ error: "unauthorized" });
    const { collectionId, userId } = req.params as { collectionId: string; userId: string };
    const allowed = await assertCanManageProject(db, uid, collectionId);
    if (!allowed) return reply.code(403).send({ error: "forbidden" });

    await db
      .delete(projectAccessLinks)
      .where(
        and(
          eq(projectAccessLinks.collectionId, collectionId),
          eq(projectAccessLinks.userId, userId),
        ),
      );
    await db
      .delete(collectionPermissions)
      .where(
        and(
          eq(collectionPermissions.collectionId, collectionId),
          eq(collectionPermissions.principalType, "user"),
          eq(collectionPermissions.principalId, userId),
        ),
      );

    opts.disconnectUser(userId);

    // If they were a project-only guest with no remaining project grants in
    // this workspace, remove the guest membership and drop active sessions.
    const [wsMember] = await db
      .select({ role: workspaceMembers.role })
      .from(workspaceMembers)
      .where(
        and(
          eq(workspaceMembers.workspaceId, allowed.workspaceId),
          eq(workspaceMembers.userId, userId),
        ),
      );
    if (wsMember?.role === "guest") {
      const remaining = await db
        .select({ id: collectionPermissions.id })
        .from(collectionPermissions)
        .innerJoin(collections, eq(collections.id, collectionPermissions.collectionId))
        .where(
          and(
            eq(collections.workspaceId, allowed.workspaceId),
            eq(collectionPermissions.principalType, "user"),
            eq(collectionPermissions.principalId, userId),
          ),
        )
        .limit(1);
      if (remaining.length === 0) {
        await db
          .delete(workspaceMembers)
          .where(
            and(
              eq(workspaceMembers.workspaceId, allowed.workspaceId),
              eq(workspaceMembers.userId, userId),
            ),
          );
        // Only drop sessions if the user has no non-guest workspace membership anywhere.
        const otherMemberships = await db
          .select({ id: workspaceMembers.id })
          .from(workspaceMembers)
          .where(and(eq(workspaceMembers.userId, userId), ne(workspaceMembers.role, "guest")))
          .limit(1);
        if (otherMemberships.length === 0) {
          await db.delete(sessionTable).where(eq(sessionTable.userId, userId));
        }
      }
    }

    return { ok: true };
  });

  // 1-click sign-in via personal project link -> real Better Auth session -> project page.
  app.post(
    "/api/join",
    { config: { rateLimit: { max: 30, timeWindow: "1 minute" } } },
    async (req, reply) => {
      const value = (req.body as { token?: unknown } | undefined)?.token;
      const match = typeof value === "string" && /^([A-Za-z0-9_-]{27})\.([A-Za-z0-9_-]{43})$/.exec(value);
      if (!match || !timingSafeEqual(Buffer.from(signature(match[1]!)), Buffer.from(match[2]!))) {
        return reply.code(404).send("Invalid invite link");
      }
      const token = match[1]!;

      const [link] = await db
        .select({
          collectionId: projectAccessLinks.collectionId,
          userId: projectAccessLinks.userId,
          email: userTable.email,
          banned: userTable.banned,
          accountRole: userTable.role,
          workspaceId: projectAccessLinks.workspaceId,
        })
        .from(projectAccessLinks)
        .innerJoin(userTable, eq(userTable.id, projectAccessLinks.userId))
        .where(eq(projectAccessLinks.token, token));

      if (!link || link.banned || link.accountRole !== "user") {
        return reply.code(404).send("This invite link is no longer valid.");
      }

      // Verify the user still holds an explicit grant on this project.
      const [grant] = await db
        .select({ id: collectionPermissions.id })
        .from(collectionPermissions)
        .where(
          and(
            eq(collectionPermissions.collectionId, link.collectionId),
            eq(collectionPermissions.principalType, "user"),
            eq(collectionPermissions.principalId, link.userId),
          ),
        );
      // A link must never log someone into a broader account.
      const memberships = await db.select().from(workspaceMembers)
        .where(eq(workspaceMembers.userId, link.userId)).limit(2);
      const otherGrants = await db.select({ id: collectionPermissions.id }).from(collectionPermissions)
        .where(and(eq(collectionPermissions.principalType, "user"),
          eq(collectionPermissions.principalId, link.userId),
          ne(collectionPermissions.collectionId, link.collectionId))).limit(1);
      if (!grant || memberships.length !== 1 || memberships[0]?.role !== "guest" ||
        memberships[0].workspaceId !== link.workspaceId || otherGrants.length) {
        return reply.code(404).send("This invite link is no longer valid.");
      }

      const password = derivedPassword(opts.secret, link.email);
      const res = await auth.api.signInEmail({
        body: { email: link.email, password },
        asResponse: true,
      });
      if (!res.ok) {
        return reply.code(403).send("Please sign in to continue.");
      }

      forwardCookies(res, reply);
      return { collectionId: link.collectionId };
    },
  );
}
