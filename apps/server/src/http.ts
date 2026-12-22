import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import cors from "@fastify/cors";
import formbody from "@fastify/formbody";
import multipart from "@fastify/multipart";
import rateLimit from "@fastify/rate-limit";
import fastifyStatic from "@fastify/static";
import websocket from "@fastify/websocket";
import {
  type CreateFastifyContextOptions,
  fastifyTRPCPlugin,
} from "@trpc/server/adapters/fastify";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import {
  createDatabase,
  oauthApplication,
  user as userTable,
  type Actor,
  type Database,
  type FieldKind,
} from "@tandem/db";
import type { AuthorIdentity } from "@tandem/editor";
import { eq, sql } from "drizzle-orm";
import { fromNodeHeaders } from "better-auth/node";
import {
  oAuthDiscoveryMetadata,
  oAuthProtectedResourceMetadata,
} from "better-auth/plugins";
import Fastify, { type FastifyReply, type FastifyRequest } from "fastify";
import { registerProjectLinkRoutes } from "./project-links.js";
import { createAuth } from "./auth.js";
import { createMailerFromEnv, type Mailer } from "./mail.js";
import { createCollabWriter, reshapeLiveDocs } from "./collab-writer.js";
import { createHocuspocus } from "./collab.js";
import { registerImageRoutes } from "./images.js";
import { registerSetupRoutes } from "./setup-routes.js";
import { registerTransferRoutes } from "./transfer/routes.js";
import { createMcpServer, MCP_BODY_LIMIT } from "./mcp.js";
import { createServices } from "./services.js";
import { appRouter } from "./trpc.js";

/**
 * Whether this user may act through MCP right now: the account must exist,
 * not be banned (ban must sever agent access even for already-issued OAuth
 * tokens), and not have the per-user kill switch off. Returns the refusal
 * message, or null when access is allowed.
 */
export async function mcpAccessError(
  db: ReturnType<typeof createDatabase>,
  userId: string,
): Promise<string | null> {
  const [u] = await db
    .select({ banned: userTable.banned })
    .from(userTable)
    .where(eq(userTable.id, userId));
  if (!u) return "MCP access denied: this account no longer exists";
  if (u.banned) return "MCP access denied: this account is banned";
  const services = createServices(db, { kind: "user", userId });
  if (!(await services.settings.mcpEnabled(userId))) {
    return "MCP access is turned off for this account (Settings > AI access)";
  }
  return null;
}

/**
 * Who an MCP token writes as: the token's user's AI, labelled with the OAuth
 * application that holds the token. The name is copied into each stamp, so
 * renaming or deleting the application later leaves past blame unchanged.
 */
export async function mcpAuthor(
  db: Database,
  token: { userId: string; clientId: string },
): Promise<AuthorIdentity> {
  const [row] = await db
    .select({ name: userTable.name, agent: oauthApplication.name })
    .from(userTable)
    .leftJoin(oauthApplication, eq(oauthApplication.clientId, token.clientId))
    .where(eq(userTable.id, token.userId));
  return {
    userId: token.userId,
    name: row?.name ?? "",
    ai: true,
    ...(row?.agent ? { agent: row.agent } : {}),
  };
}

/**
 * The single Node runtime. Hosts the tRPC API + Better Auth today; Phase 3
 * mounts Hocuspocus (/collab) and the MCP HTTP transport (/mcp) here too.
 * One db instance is shared by services and auth (PGlite = one connection).
 */
/** Proxies trusted for X-Forwarded-For when none are configured: anything on
 * a private network, which is where Caddy (compose) or a platform proxy talks
 * to the app from. The app port itself must not be reachable from there by
 * clients, or they could claim any IP. */
const PRIVATE_PROXIES = "loopback,linklocal,uniquelocal";

/**
 * Fastify's `trustProxy` from TRUST_PROXY: the proxies whose X-Forwarded-For
 * is believed, as IPs, CIDRs or the names loopback, linklocal and
 * uniquelocal (comma-separated). Unset means PRIVATE_PROXIES; "0" or "false"
 * means none (the app port is exposed directly). A hop count ("1", "2") was
 * the old format: Fastify now ignores counts, since they can't tell a proxy
 * from a client, so they read as PRIVATE_PROXIES, with a warning.
 */
export function trustProxyFrom(value: string | undefined): string | false {
  const v = value?.trim();
  if (v === undefined || v === "") return PRIVATE_PROXIES;
  if (v === "0" || v.toLowerCase() === "false") return false;
  if (/^\d+$/.test(v)) {
    console.warn(
      `TRUST_PROXY=${v} is a hop count, which is no longer supported; trusting proxies on private networks (${PRIVATE_PROXIES}). Set TRUST_PROXY to your proxies' addresses to silence this.`,
    );
    return PRIVATE_PROXIES;
  }
  return v;
}

export async function buildHttpServer(
  injectedDb?: ReturnType<typeof createDatabase>,
  opts?: { mailer?: Mailer | null },
) {
  const isProd = process.env.NODE_ENV === "production";
  // Fail fast in production rather than fall back to a forgeable default secret.
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret || secret.length < 16 || secret.startsWith("replace")) {
    throw new Error(
      "BETTER_AUTH_SECRET must be set to a strong value (openssl rand -base64 32)",
    );
  }
  // A prod instance that silently falls back to localhost URLs breaks cookies,
  // CORS, and OAuth discovery in confusing ways — refuse to boot instead.
  if (isProd) {
    for (const key of ["BETTER_AUTH_URL", "WEB_ORIGIN", "DATABASE_URL"] as const) {
      if (!process.env[key]) throw new Error(`${key} must be set in production`);
    }
  }
  const db = injectedDb ?? createDatabase(process.env.DATABASE_URL);
  // Email is optional (SMTP_URL); tests inject a fake to observe sends.
  const mailer = opts?.mailer !== undefined ? opts.mailer : createMailerFromEnv();
  const auth = createAuth(db, mailer);
  // Hocuspocus builds actor-scoped services per connection from the db.
  const hocuspocus = createHocuspocus(db, auth);
  const app = Fastify({
    logger: { level: process.env.LOG_LEVEL ?? "info" },
    // Behind a reverse proxy every request would otherwise come from the
    // proxy's IP, so all users would share one rate-limit bucket.
    trustProxy: trustProxyFrom(process.env.TRUST_PROXY),
    // tRPC batches procedures into one path segment; the 100-char default
    // 404s any page that batches more than a handful of queries.
    maxParamLength: 5000,
  });

  await app.register(cors, {
    origin: process.env.WEB_ORIGIN ?? "http://localhost:5173",
    credentials: true,
  });

  // Security headers on every response except the image route, which sets its
  // own stricter sandbox CSP. Everything the app loads is same-origin (bundled
  // assets, fonts, KaTeX), so a tight policy holds; inline styles (author tints,
  // presence dots) need 'unsafe-inline' for style-src, and the collab WebSocket
  // needs its ws(s) origin in connect-src. With BETTER_AUTH_URL set (enforced
  // in prod) that's pinned to our own host; dev falls back to any ws host
  // (Vite serves the page, so this CSP mostly doesn't apply there anyway).
  const publicUrl = process.env.BETTER_AUTH_URL;
  const appUrl = publicUrl ?? process.env.WEB_ORIGIN ?? "http://localhost:5173";
  const mcpResourceMetadataUrl = new URL(
    "/.well-known/oauth-protected-resource",
    appUrl,
  ).href;
  const wsOrigin = publicUrl
    ? `${new URL(publicUrl).protocol === "https:" ? "wss" : "ws"}://${new URL(publicUrl).host}`
    : "ws: wss:";
  const csp = [
    "default-src 'self'",
    "script-src 'self'",
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self'",
    `connect-src 'self' ${wsOrigin}`,
    "object-src 'none'",
    "frame-ancestors 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join("; ");
  app.addHook("onRequest", async (req, reply) => {
    // Skip the image route (own CSP) and the WebSocket upgrade (/collab).
    if (req.url.startsWith("/api/images") || req.url.startsWith("/collab")) return;
    reply.header("content-security-policy", csp);
    reply.header("x-content-type-options", "nosniff");
    reply.header("x-frame-options", "DENY");
    reply.header("referrer-policy", "strict-origin-when-cross-origin");
    reply.header("permissions-policy", "camera=(), microphone=(), geolocation=()");
    if (isProd) reply.header("strict-transport-security", "max-age=15552000; includeSubDomains");
  });

  // Rate limiting (in-memory). Not global — the high-frequency tRPC/collab
  // traffic is left alone; only the abusable/expensive endpoints opt in below
  // (MCP, image upload, zip import) via each route's `config.rateLimit`.
  // E2E harnesses sign up dozens of users per minute from one IP and set
  // DISABLE_RATE_LIMITS=1; the allowList here becomes the default for every
  // route-level limit, so production behaviour is otherwise untouched.
  await app.register(rateLimit, {
    global: false,
    allowList: () => process.env.DISABLE_RATE_LIMITS === "1",
  });

  // OAuth token requests are form-encoded; parse them so /api/auth/* accepts them.
  await app.register(formbody);
  await app.register(multipart);
  await app.register(websocket);
  await registerImageRoutes(app, db, auth, {
    secret,
    mcpGate: (userId) => mcpAccessError(db, userId),
  });
  await registerTransferRoutes(app, db, auth, hocuspocus);
  await registerProjectLinkRoutes(app, db, auth, {
    secret,
    publicUrl: appUrl,
    disconnectUser(userId) {
      // Force existing subscriptions through fresh authorization on reconnect.
      for (const document of hocuspocus.documents.values()) {
        for (const connection of document.getConnections()) {
          if (connection.context?.userId === userId) connection.close();
        }
      }
    },
  });
  await registerSetupRoutes(app, db, auth, { emailEnabled: !!mailer });

  // Realtime collaboration. Hocuspocus v4 returns a ClientConnection we pump
  // ourselves (it dropped the `ws` library for crossws).
  app.get("/collab", { websocket: true }, (socket, req) => {
    const request = new Request(`http://localhost${req.url}`, {
      headers: fromNodeHeaders(req.headers),
    });
    const connection = hocuspocus.handleConnection(socket as never, request);
    socket.on("message", (data: Buffer) =>
      connection.handleMessage(new Uint8Array(data)),
    );
    socket.on("close", (code: number, reason: Buffer) =>
      connection.handleClose({ code, reason: reason.toString() } as never),
    );
    // Without this, an 'error' event on the raw ws socket is unhandled and
    // throws, taking down the process.
    socket.on("error", (err: Error) => {
      app.log.error({ err }, "collab socket error");
      connection.handleClose({ code: 1011, reason: "error" } as never);
    });
  });

  // Bridge a Fastify request/reply to the WHATWG Request/Response that Better
  // Auth's handlers speak. Re-encode the parsed body to match its content-type
  // (OAuth token requests are form-encoded; everything else is JSON).
  const toWebRequest = (request: FastifyRequest): Request => {
    const headers = fromNodeHeaders(request.headers);
    let body: string | undefined;
    if (request.body) {
      const isForm = (headers.get("content-type") ?? "").includes(
        "application/x-www-form-urlencoded",
      );
      body = isForm
        ? new URLSearchParams(request.body as Record<string, string>).toString()
        : JSON.stringify(request.body);
    }
    return new Request(new URL(request.url, `http://${request.headers.host}`), {
      method: request.method,
      headers,
      ...(body !== undefined ? { body } : {}),
    });
  };
  const sendWebResponse = async (reply: FastifyReply, response: Response) => {
    reply.status(response.status);
    response.headers.forEach((value, key) => {
      reply.header(key, value);
    });
    return reply.send(response.body ? await response.text() : null);
  };

  // Better Auth handles all /api/auth/* routes (sign-up, sign-in, session, and
  // the MCP OAuth endpoints: /mcp/authorize, /mcp/token, /mcp/register, …).
  // The credential endpoints get tight per-IP limits (brute-force protection);
  // the rest share a generous cap. Static routes win over the wildcard, so the
  // tight routes shadow the catch-all for their paths only.
  const authHandler = async (request: FastifyRequest, reply: FastifyReply) =>
    sendWebResponse(reply, await auth.handler(toWebRequest(request)));
  app.post(
    "/api/auth/sign-in/email",
    { config: { rateLimit: { max: 20, timeWindow: "1 minute" } } },
    authHandler,
  );
  app.post(
    "/api/auth/sign-up/email",
    { config: { rateLimit: { max: 10, timeWindow: "1 minute" } } },
    authHandler,
  );
  // Each request emails the account owner — keep it too slow for mail-bombing.
  app.post(
    "/api/auth/request-password-reset",
    { config: { rateLimit: { max: 5, timeWindow: "1 minute" } } },
    authHandler,
  );
  app.route({
    method: ["GET", "POST"],
    url: "/api/auth/*",
    config: { rateLimit: { max: 300, timeWindow: "1 minute" } },
    handler: authHandler,
  });

  // OAuth discovery — MUST be at the domain root (and RFC 9728 resource-path
  // variant) for MCP clients to find it.
  const discovery = oAuthDiscoveryMetadata(auth);
  const protectedResource = oAuthProtectedResourceMetadata(auth);
  app.get("/.well-known/oauth-authorization-server", async (req, reply) =>
    sendWebResponse(reply, await discovery(toWebRequest(req))),
  );
  for (const path of [
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/mcp",
  ]) {
    app.get(path, async (req, reply) =>
      sendWebResponse(reply, await protectedResource(toWebRequest(req))),
    );
  }

  // Data-free ping over a doc's live channel; only connections that already
  // passed onAuthenticate for the doc receive it, and they refetch through
  // their own RLS-scoped queries. Shared by tRPC mutations and MCP tools.
  const notifyDocument = (documentId: string, topic: "comments" | "snapshots" | "meta") => {
    hocuspocus.documents.get(documentId)?.broadcastStateless(JSON.stringify({ topic }));
  };

  await app.register(fastifyTRPCPlugin, {
    prefix: "/trpc",
    trpcOptions: {
      router: appRouter,
      createContext: async ({ req }: CreateFastifyContextOptions) => {
        const session = await auth.api.getSession({
          headers: fromNodeHeaders(req.headers),
        });
        // Unauthenticated -> a no-privilege user actor (RLS sees nothing), never
        // SYSTEM, so a future non-protected procedure can't run as superuser.
        const actor: Actor = { kind: "user", userId: session?.user.id ?? "" };
        const author = session
          ? { userId: session.user.id, name: session.user.name, ai: false }
          : undefined;
        const services = createServices(db, actor, author);
        // A restore writes through the live doc as the human — build the writer
        // here where Hocuspocus is in scope, wired to snapshots for pre-restore.
        const collabWriter =
          session && author
            ? createCollabWriter(hocuspocus, services.documents, author, services.snapshots)
            : undefined;
        return {
          services,
          collabWriter,
          user: session?.user ?? null,
          mailer,
          appUrl,
          notifyDocument,
          reshapeLiveDocs: (field: { id: string; kind: FieldKind }) => reshapeLiveDocs(hocuspocus, field, actor.userId),
          // Remaining 2FA backup codes (server-only Better Auth endpoint);
          // null when the user isn't enrolled.
          countBackupCodes: async (userId: string) => {
            try {
              const res = await auth.api.viewBackupCodes({ body: { userId } });
              return res.backupCodes.length;
            } catch {
              return null;
            }
          },
        };
      },
    },
  });

  // MCP over HTTP, in-process with Hocuspocus so agent writes use the live
  // write path. Gated by Better Auth's MCP OAuth (bearer access token); the
  // 401 carries the resource-metadata challenge MCP clients follow.
  // A well-behaved agent makes well under this; higher is a runaway loop.
  // Base64 image uploads exceed Fastify's 1MiB default body cap; bounded by
  // the upload tool's own decoded-size limit.
  app.post("/mcp", { bodyLimit: MCP_BODY_LIMIT, config: { rateLimit: { max: 240, timeWindow: "1 minute" } } }, async (req, reply) => {
    const token = await auth.api.getMcpSession({
      headers: fromNodeHeaders(req.headers),
    });
    if (!token) {
      // Advertise the configured public origin, not Fastify's internal HTTP
      // connection behind the TLS reverse proxy. OAuth clients require the
      // protected-resource metadata URL to remain HTTPS in production.
      const challenge = `Bearer resource_metadata="${mcpResourceMetadataUrl}"`;
      return reply
        .code(401)
        .header("WWW-Authenticate", challenge)
        .header("Access-Control-Expose-Headers", "WWW-Authenticate")
        .send({
          jsonrpc: "2.0",
          error: { code: -32000, message: "Unauthorized: authentication required" },
          id: null,
        });
    }
    // A valid OAuth token is not enough: the account must still exist, not be
    // banned, and not have agents turned off. (Bans don't revoke already-issued
    // MCP access tokens, so this check is what actually severs agent access.)
    const denial = await mcpAccessError(db, token.userId);
    if (denial) {
      return reply.code(403).send({
        jsonrpc: "2.0",
        error: { code: -32000, message: denial },
        id: null,
      });
    }
    reply.hijack();
    // The agent acts as the token's user: services + collab writes are scoped
    // to that user's workspaces (RLS + the live Y.Doc write path), and every
    // span it writes is attributed to that user's AI in the blame layer.
    const actor: Actor = { kind: "user", userId: token.userId };
    const author = await mcpAuthor(db, token);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    const mcpReadOnly =
      process.env.MCP_READ_ONLY === "1" ||
      process.env.MCP_READ_ONLY?.toLowerCase() === "true";
    const services = createServices(db, actor, author);
    const server = createMcpServer(services, {
      publicUrl: appUrl,
      writer: mcpReadOnly ? undefined : createCollabWriter(hocuspocus, services.documents, author),
      // Audit trail: every successful agent write, attributed to the human
      // whose token acted. Fire-and-forget; an audit hiccup must not fail
      // the tool call.
      audit: (action, detail, workspaceId, target) => {
        void services.settings
          .recordAudit({
            workspaceId,
            userId: token.userId,
            ai: true,
            action,
            detail,
            documentId: target.documentId,
            sessionId: target.sessionId === null ? null : String(target.sessionId),
          })
          .catch((err) => app.log.error({ err }, "audit write failed"));
      },
      notify: notifyDocument,
      identity: author,
      uploads: mcpReadOnly ? undefined : { secret },
      readOnly: mcpReadOnly,
    });
    reply.raw.on("close", () => {
      transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req.raw, reply.raw, req.body);
  });

  // Stateless Streamable HTTP: GET SSE streams and DELETE session teardown
  // are unsupported; MCP spec requires 405 Method Not Allowed (not 404).
  app.route({
    method: ["GET", "DELETE"],
    url: "/mcp",
    handler: async (_req, reply) =>
      reply.code(405).header("Allow", "POST").send({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Method not allowed." },
        id: null,
      }),
  });

  // Readiness, not just liveness: a healthy report means the database
  // answers too, so orchestration notices a DB outage, not only a dead process.
  app.get("/health", async (_req, reply) => {
    try {
      await Promise.race([
        db.execute(sql`SELECT 1`),
        new Promise((_, rej) => setTimeout(() => rej(new Error("db timeout")), 2000)),
      ]);
      return { ok: true };
    } catch (err) {
      app.log.error({ err }, "healthcheck failed");
      return reply.code(503).send({ ok: false });
    }
  });

  // Single-deployable: serve the built web SPA when present (production). In
  // dev the dist doesn't exist and Vite serves the app instead.
  const webDist = fileURLToPath(new URL("../../web/dist", import.meta.url));
  if (existsSync(webDist)) {
    await app.register(fastifyStatic, { root: webDist, wildcard: false });
    const apiPrefixes = ["/trpc", "/api", "/mcp", "/collab", "/.well-known", "/health"];
    app.setNotFoundHandler((req, reply) => {
      if (req.method === "GET" && !apiPrefixes.some((p) => req.url.startsWith(p))) {
        return reply.sendFile("index.html"); // SPA fallback for client routes
      }
      return reply.code(404).send({ error: "not found" });
    });
  }

  // Shutdown: run pending debounced stores now and wait for every in-flight
  // save, so edits made within the debounce window survive a restart.
  app.addHook("onClose", async () => {
    hocuspocus.closeConnections();
    hocuspocus.flushPendingStores();
    await Promise.all([...hocuspocus.documents.values()].map((d) => d.saveMutex.waitForUnlock()));
  });

  return app;
}
