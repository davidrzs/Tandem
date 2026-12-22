import { useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useAppContext } from "../App.js";
import { friendlyError } from "../errors.js";
import { trpc } from "../trpc.js";
import { collectionTone } from "./colors.js";
import { useCreateDocument } from "./create-document.js";
import { Icon } from "./Icon.js";
import { PromptDialog } from "./Modal.js";
import { notificationHref, notificationVerb } from "./notification-link.js";
import { displayTitle, documentCount } from "./outline.js";
import { useRecentDocs } from "./recents.js";
import { timeAgo } from "./time.js";
import { useToast } from "./toast.js";

function slugify(name: string) {
  return (
    name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "") +
    "-" +
    Math.floor(performance.now()).toString(36)
  );
}

/** Calm project hub: your projects (collections) with their top-level pages,
 * plus a compact list of recently viewed & starred documents. */
export function Home() {
  const { workspaceId, collections, openSearch } = useAppContext();
  const navigate = useNavigate();
  const toast = useToast();
  const utils = trpc.useUtils();
  const [creatingProject, setCreatingProject] = useState(false);

  const workspaces = trpc.workspaces.mine.useQuery();
  const workspace = workspaces.data?.find((w) => w.id === workspaceId);
  const wsCollections = useMemo(
    () => collections.filter((c) => c.workspaceId === workspaceId),
    [collections, workspaceId],
  );

  // Load each collection's top-level tree so project cards show their main pages.
  const trees = trpc.useQueries((t) =>
    wsCollections.map((c) => t.documents.tree({ collectionId: c.id }, { staleTime: 30_000 })),
  );

  const notifications = trpc.notifications.list.useQuery({
    workspaceId: workspaceId ?? undefined,
  });
  const markNotificationRead = trpc.notifications.markRead.useMutation({
    onSuccess: async () => {
      await Promise.all([
        utils.notifications.list.invalidate(),
        utils.notifications.unreadCount.invalidate(),
      ]);
    },
  });
  const favorites = trpc.favorites.list.useQuery();
  const createCollection = trpc.collections.create.useMutation({
    onSuccess: async (col) => {
      await utils.collections.list.invalidate();
      navigate(`/c/${col.id}`);
    },
    onError: (err) => toast(friendlyError(err, "Couldn't create project."), "danger"),
  });
  const createDocument = useCreateDocument(workspaceId, (id) => navigate(`/d/${id}`));

  const recents = useRecentDocs(workspaceId, 8);
  const workspaceFavorites = (favorites.data ?? []).filter(
    (d) => d.workspaceId === workspaceId && !d.archivedAt,
  );
  const unread = (notifications.data ?? []).filter((n) => !n.readAt);

  const recentItems = useMemo(() => {
    const seen = new Set<string>();
    const items: Array<{ id: string; title: string; starred: boolean }> = [];
    for (const fav of workspaceFavorites) {
      if (seen.has(fav.id)) continue;
      seen.add(fav.id);
      items.push({ id: fav.id, title: fav.title || "Untitled", starred: true });
    }
    for (const rec of recents) {
      if (seen.has(rec.id)) continue;
      seen.add(rec.id);
      items.push({ id: rec.id, title: rec.title || "Untitled", starred: false });
    }
    return items.slice(0, 8);
  }, [workspaceFavorites, recents]);

  return (
    <div className="home hub-home">
      <header className="hub-header">
        <div>
          <h1>{workspace?.name ?? "Projects"}</h1>
          <p className="hub-sub">
            {wsCollections.length === 0 && workspace?.canCreateProject
              ? "Create a project to organize your pages and files."
              : `${wsCollections.length} project${wsCollections.length === 1 ? "" : "s"}`}
          </p>
        </div>
        <div className="hub-actions">
          <button type="button" className="btn ghost" onClick={() => openSearch("")}>
            <Icon name="search" size={14} />
            Search
            <kbd>⌘K</kbd>
          </button>
          {workspace?.canCreateProject && (
            <button
              type="button"
              className="btn primary"
              onClick={() => setCreatingProject(true)}
            >
              <Icon name="plus" size={14} />
              New project
            </button>
          )}
        </div>
      </header>

      {unread.length > 0 && (
        <section className="hub-inbox" aria-label="Unread notifications">
          <div className="hub-section-label">Unread · {unread.length}</div>
          <div className="hub-inbox-list">
            {unread.slice(0, 4).map((n) => {
              const href = notificationHref(n);
              const inner = (
                <>
                  <Icon name="comment" size={14} className="hub-inbox-icon" />
                  <span className="hub-inbox-text">
                    <strong>{n.actorName || "Someone"}</strong> {notificationVerb(n.kind)}{" "}
                    <span className="hub-inbox-doc">{n.documentTitle || "Untitled"}</span>
                    {n.snippet && <span className="hub-inbox-snippet"> — {n.snippet}</span>}
                  </span>
                  <span className="hub-inbox-time">{timeAgo(n.createdAt)}</span>
                </>
              );
              return href ? (
                <Link
                  key={n.id}
                  className="hub-inbox-row"
                  to={href}
                  onClick={() => markNotificationRead.mutate({ id: n.id })}
                >
                  {inner}
                </Link>
              ) : (
                <div key={n.id} className="hub-inbox-row">
                  {inner}
                </div>
              );
            })}
          </div>
        </section>
      )}

      <section className="hub-section">
        <div className="hub-section-label">Projects</div>
        {wsCollections.length === 0 ? (
          <div className="hub-empty">
            <p>No projects yet.</p>
            {workspace?.canCreateProject && (
              <button
                type="button"
                className="btn primary"
                onClick={() => setCreatingProject(true)}
              >
                <Icon name="plus" size={14} />
                Create your first project
              </button>
            )}
          </div>
        ) : (
          <div className="project-grid">
            {wsCollections.map((col, idx) => {
              const tree = trees[idx]?.data ?? [];
              const total = documentCount(tree);
              const topPages = tree.slice(0, 4);
              return (
                <div key={col.id} className="project-card">
                  <div className="project-card-head">
                    <Link to={`/c/${col.id}`} className="project-card-title">
                      <Icon
                        name="folder"
                        size={16}
                        className="project-card-icon tree-folder-icon"
                        data-tone={collectionTone(col.id)}
                      />
                      <span>{col.name}</span>
                    </Link>
                    <div className="project-card-meta">
                      <span>{total}</span>
                      {col.writable && (
                        <button
                          type="button"
                          className="row-action"
                          title={`New page in ${col.name}`}
                          aria-label={`New page in ${col.name}`}
                          disabled={createDocument.isPending}
                          onClick={() =>
                            createDocument.mutate({ collectionId: col.id, title: "" })
                          }
                        >
                          <Icon name="plus" size={14} />
                        </button>
                      )}
                    </div>
                  </div>
                  {col.description && (
                    <p className="project-card-desc">{col.description}</p>
                  )}
                  {topPages.length > 0 ? (
                    <ul className="project-pages">
                      {topPages.map((page) => (
                        <li key={page.id}>
                          <Link to={`/d/${page.id}`} className="project-page-link">
                            <Icon
                              name={page.children.length > 0 ? "folder" : "page"}
                              size={13}
                              className="project-page-icon"
                            />
                            <span>{displayTitle(page)}</span>
                            <span className="project-page-time">{timeAgo(page.updatedAt)}</span>
                          </Link>
                        </li>
                      ))}
                      {tree.length > 4 && (
                        <li>
                          <Link to={`/c/${col.id}`} className="project-more">
                            +{tree.length - 4} more…
                          </Link>
                        </li>
                      )}
                    </ul>
                  ) : (
                    <p className="project-empty">Empty project</p>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </section>

      {recentItems.length > 0 && (
        <section className="hub-section">
          <div className="hub-section-label">Recent</div>
          <div className="recent-list">
            {recentItems.map((item) => (
              <Link key={item.id} to={`/d/${item.id}`} className="recent-row">
                <Icon
                  name={item.starred ? "star" : "page"}
                  size={14}
                  className={"recent-row-icon" + (item.starred ? " starred" : "")}
                />
                <span className="recent-row-title">{item.title}</span>
              </Link>
            ))}
          </div>
        </section>
      )}

      {creatingProject && workspace?.canCreateProject && (
        <PromptDialog
          title="New project"
          label="Project name"
          submitLabel="Create project"
          placeholder="e.g. Reliability Benchmarking"
          onClose={() => setCreatingProject(false)}
          onSubmit={(name) => {
            setCreatingProject(false);
            createCollection.mutate({
              name,
              slug: slugify(name),
              ...(workspaceId ? { workspaceId } : {}),
            });
          }}
        />
      )}
    </div>
  );
}
