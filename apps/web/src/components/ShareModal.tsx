import { friendlyError } from "../errors.js";
import { trpc } from "../trpc.js";
import { useCallback, useEffect, useState, type FormEvent } from "react";
import type { CollectionInfo } from "../App.js";
import { authorColor, authorKey } from "./colors.js";
import { Icon } from "./Icon.js";
import { Modal } from "./Modal.js";
import { useToast } from "./toast.js";

interface SharedMember {
  userId: string;
  name: string;
  email: string;
  role: "read" | "read_write";
  joinUrl: string | null;
  createdAt: string;
}

/**
 * Whole-project sharing: add a person by name (and optional email) to get a
 * personal 1-click sign-in link backed by a real Tandem account scoped ONLY to
 * this project.
 */
export function ShareModal({
  collection,
  onClose,
}: {
  collection: CollectionInfo;
  onClose: () => void;
}) {
  const toast = useToast();
  const [members, setMembers] = useState<SharedMember[]>([]);
  const [loading, setLoading] = useState(true);
  const [forbidden, setForbidden] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const [name, setName] = useState("");
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<"read" | "read_write">("read_write");
  const [lastLink, setLastLink] = useState<{ name: string; url: string } | null>(null);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch(`/api/projects/${collection.id}/links`, {
        credentials: "include",
      });
      if (res.status === 403) {
        setForbidden(true);
        return;
      }
      if (!res.ok) throw new Error("Couldn't load sharing settings");
      const data = (await res.json()) as { members: SharedMember[] };
      setMembers(data.members);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Couldn't load sharing settings");
    } finally {
      setLoading(false);
    }
  }, [collection.id]);

  useEffect(() => {
    void load();
  }, [load]);

  const copyLink = async (url: string, label = "Invite link copied") => {
    try {
      await navigator.clipboard.writeText(url);
      toast(label);
    } catch {
      toast("Couldn't copy automatically — copy the link below", "danger");
    }
  };

  const handleAdd = async (e: FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/projects/${collection.id}/links`, {
        method: "POST",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          name: name.trim(),
          ...(email.trim() ? { email: email.trim() } : {}),
          role,
        }),
      });
      const data = (await res.json()) as { member?: SharedMember; error?: string };
      if (!res.ok || !data.member) {
        throw new Error(data.error ?? "Couldn't add person");
      }
      setName("");
      setEmail("");
      if (data.member.joinUrl) {
        setLastLink({ name: data.member.name, url: data.member.joinUrl });
        void copyLink(data.member.joinUrl, `1-click link copied for ${data.member.name}`);
      } else {
        toast(`Shared with ${data.member.name}`);
      }
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't add person");
    } finally {
      setBusy(false);
    }
  };

  const handleRoleChange = async (userId: string, nextRole: "read" | "read_write") => {
    setError(null);
    try {
      const res = await fetch(`/api/projects/${collection.id}/links/${encodeURIComponent(userId)}`, {
        method: "PATCH",
        credentials: "include",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ role: nextRole }),
      });
      if (!res.ok) throw new Error("Couldn't update role");
      setMembers((prev) => prev.map((m) => (m.userId === userId ? { ...m, role: nextRole } : m)));
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't update role");
    }
  };

  const handleRemove = async (member: SharedMember) => {
    setError(null);
    try {
      const res = await fetch(
        `/api/projects/${collection.id}/links/${encodeURIComponent(member.userId)}`,
        { method: "DELETE", credentials: "include" },
      );
      if (!res.ok) throw new Error("Couldn't remove access");
      setMembers((prev) => prev.filter((m) => m.userId !== member.userId));
      if (lastLink?.name === member.name) setLastLink(null);
      toast(`Removed direct access for ${member.name}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't remove access");
    }
  };

  return (
    <Modal title={`Share "${collection.name}"`} onClose={onClose}>
      {forbidden ? (
        <p className="modal-note">
          Only a workspace owner or admin can manage sharing for this project.
        </p>
      ) : (
        <div className="share-body">
          <p className="share-intro">
            Invite a new guest to <strong>this project</strong> with a personal
            link. Existing users sign in normally. Workspace and group permissions still apply.
          </p>

          <form className="share-form" onSubmit={handleAdd}>
            <div className="share-form-row">
              <input
                type="text"
                placeholder="Name (e.g. Prof. Müller)"
                value={name}
                onChange={(e) => setName(e.target.value)}
                required
                autoFocus
              />
              <select
                value={role}
                aria-label="Access level"
                onChange={(e) => setRole(e.target.value as "read" | "read_write")}
              >
                <option value="read_write">Can edit</option>
                <option value="read">Can view</option>
              </select>
            </div>
            <div className="share-form-row">
              <input
                type="email"
                placeholder="Email (optional)"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
              />
              <button type="submit" className="btn primary" disabled={busy || !name.trim()}>
                {busy ? "Adding…" : "Add & copy link"}
              </button>
            </div>
          </form>

          {lastLink && (
            <div className="share-link-box">
              <div className="share-link-label">
                1-click link for <strong>{lastLink.name}</strong>
              </div>
              <div className="share-link-row">
                <input
                  type="text"
                  readOnly
                  value={lastLink.url}
                  onFocus={(e) => e.currentTarget.select()}
                />
                <button
                  type="button"
                  className="btn"
                  onClick={() => void copyLink(lastLink.url)}
                >
                  Copy
                </button>
              </div>
            </div>
          )}

          {error && <div className="auth-error">{error}</div>}

          <WorkspaceAccess collection={collection} />
          <div className="share-list-wrap">
            <h3>Direct access</h3>
            {loading ? (
              <p className="modal-note">
                <span className="shimmer">Loading…</span>
              </p>
            ) : members.length === 0 ? (
              <p className="modal-note">No individual grants. Workspace and group permissions still apply.</p>
            ) : (
              <ul className="share-members">
                {members.map((m) => (
                  <li key={m.userId} className="share-member-row">
                    <span
                      className="share-avatar"
                      style={{ background: authorColor(authorKey(m.userId, false)) }}
                    >
                      {m.name.slice(0, 1).toUpperCase()}
                    </span>
                    <span className="share-member-info">
                      <strong>{m.name}</strong>
                      {!m.email.endsWith("@tandem.local") && <span>{m.email}</span>}
                    </span>
                    <select
                      className="share-role-select"
                      value={m.role}
                      aria-label={`Role for ${m.name}`}
                      onChange={(e) =>
                        void handleRoleChange(m.userId, e.target.value as "read" | "read_write")
                      }
                    >
                      <option value="read_write">Can edit</option>
                      <option value="read">Can view</option>
                    </select>
                    {m.joinUrl && (
                      <button
                        type="button"
                        className="row-action"
                        title="Copy 1-click link"
                        aria-label={`Copy 1-click link for ${m.name}`}
                        onClick={() => void copyLink(m.joinUrl!, `Copied link for ${m.name}`)}
                      >
                        <Icon name="share" size={14} />
                      </button>
                    )}
                    <button
                      type="button"
                      className="row-action"
                      title={`Remove ${m.name}`}
                      aria-label={`Remove ${m.name}`}
                      onClick={() => void handleRemove(m)}
                    >
                      <Icon name="close" size={14} />
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        </div>
      )}
    </Modal>
  );
}

function WorkspaceAccess({ collection }: { collection: CollectionInfo }) {
  const utils = trpc.useUtils();
  const [error, setError] = useState<string | null>(null);

  const permissions = trpc.collections.permissions.useQuery({ id: collection.id });
  const groups = trpc.groups.list.useQuery({ workspaceId: collection.workspaceId });

  const setDefaultRole = trpc.collections.setDefaultRole.useMutation();
  const grant = trpc.collections.grant.useMutation();
  const revoke = trpc.collections.revoke.useMutation();

  const [principal, setPrincipal] = useState("");
  const [role, setRole] = useState<"read" | "read_write">("read");

  const run = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      await Promise.all([
        utils.collections.permissions.invalidate({ id: collection.id }),
        utils.collections.list.invalidate(),
      ]);
    } catch (e) {
      setError(friendlyError(e));
    }
  };

  const principalName = (id: string): string => {
    const g = (groups.data ?? []).find((g) => g.id === id);
    return g ? `${g.name} (group)` : `${id} (group)`;
  };

  const grants = (permissions.data ?? []).filter((p) => p.principalType === "group");
  return (
    <details>
      <summary>Workspace and group access</summary>
      <label className="field">
        <span>Workspace members (excluding guests)</span>
        <select
          value={collection.defaultRole}
          onChange={(e) =>
            void run(() =>
              setDefaultRole.mutateAsync({
                id: collection.id,
                role: e.target.value as "none" | "read" | "read_write",
              }),
            )
          }
        >
          <option value="read_write">Can edit</option>
          <option value="read">Can view</option>
          <option value="none">No access (invited people only)</option>
        </select>
      </label>

      <h3>Group access</h3>
      {permissions.isLoading && <p className="modal-note"><span className="shimmer">Loading…</span></p>}
      {grants.length === 0 && !permissions.isLoading && (
        <p className="modal-note">No explicit grants yet.</p>
      )}
      <ul className="grant-list">
        {grants.map((p) => (
          <li key={p.id}>
            <span className="grant-who">
              {principalName(p.principalId)}
            </span>
            <span className="grant-role">
              {p.role === "read_write" ? "can edit" : "can view"}
            </span>
            <button type="button"
              className="row-action"
              title="Revoke" aria-label="Revoke"
              onClick={() =>
                void run(() =>
                  revoke.mutateAsync({
                    id: collection.id,
                    principalType: p.principalType as "user" | "group",
                    principalId: p.principalId,
                  }),
                )
              }
            >
              <Icon name="close" size={14} />
            </button>
          </li>
        ))}
      </ul>

      <div className="grant-add">
        <select value={principal} onChange={(e) => setPrincipal(e.target.value)}>
          <option value="">Add a group…</option>
          {(groups.data ?? []).map((g) => (
            <option key={g.id} value={`group:${g.id}`}>
              {g.name} (group)
            </option>
          ))}
        </select>
        <select
          value={role}
          onChange={(e) => setRole(e.target.value as "read" | "read_write")}
        >
          <option value="read">Can view</option>
          <option value="read_write">Can edit</option>
        </select>
        <button type="button"
          className="btn primary"
          disabled={!principal || grant.isPending}
          onClick={() => {
            const [type, id] = principal.split(/:(.*)/s) as [string, string];
            void run(() =>
              grant.mutateAsync({
                id: collection.id,
                principalType: type as "user" | "group",
                principalId: id,
                role,
              }),
            ).then(() => setPrincipal(""));
          }}
        >
          Grant
        </button>
      </div>
      {permissions.error && <p role="alert">Could not load permissions.</p>}
      {error && <div className="modal-error">{error}</div>}
    </details>
  );
}
