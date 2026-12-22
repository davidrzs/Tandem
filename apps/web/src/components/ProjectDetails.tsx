import { useState } from "react";
import type { CollectionInfo } from "../App.js";
import { friendlyError } from "../errors.js";
import { trpc } from "../trpc.js";
import { Modal } from "./Modal.js";

type Details = Pick<CollectionInfo, "name" | "description">;
const limits = { name: 200, description: 2000 };

function useProjectUpdate(id: string) {
  const utils = trpc.useUtils();
  const update = trpc.collections.update.useMutation();
  const [error, setError] = useState("");
  async function save(patch: { name?: string; description?: string }) {
    setError("");
    try {
      const saved = await update.mutateAsync({ id, ...patch });
      if (!saved) {
        setError("This project is no longer editable.");
        return false;
      }
      await utils.collections.list.invalidate();
      return true;
    } catch (e) {
      setError(friendlyError(e, "Couldn't save project changes."));
      return false;
    }
  }
  return { save, error, pending: update.isPending };
}

export function EditProjectDialog({ project, onClose }: { project: CollectionInfo; onClose: () => void }) {
  const [name, setName] = useState(project.name);
  const [description, setDescription] = useState(project.description ?? "");
  const { save, error, pending } = useProjectUpdate(project.id);
  return (
    <Modal title="Edit project" onClose={onClose}>
      <form className="dialog-form" onSubmit={async (event) => {
        event.preventDefault();
        const patch = {
          ...(name !== project.name && { name: name.trim() }),
          ...(description !== (project.description ?? "") && { description: description.trim() }),
        };
        if (!Object.keys(patch).length || await save(patch)) onClose();
      }}>
        <label className="field">
          <span>Name</span>
          <input required maxLength={limits.name} value={name} onChange={(e) => setName(e.target.value)} />
        </label>
        <label className="field">
          <span>Description</span>
          <textarea rows={3} maxLength={limits.description} value={description}
            onChange={(e) => setDescription(e.target.value)} />
        </label>
        {error && <div role="alert" className="error-detail">{error}</div>}
        <div className="dialog-actions">
          <button type="button" className="btn" onClick={onClose}>Cancel</button>
          <button className="btn primary" type="submit" disabled={!name.trim() || pending}>Save</button>
        </div>
      </form>
    </Modal>
  );
}

export function ProjectField({ project, field, fallback }: {
  project: CollectionInfo;
  field: keyof Details;
  fallback?: string;
}) {
  const value = project[field] ?? "";
  const [draft, setDraft] = useState<string | null>(null);
  const { save, error, pending } = useProjectUpdate(project.id);
  const title = field === "name";
  const label = title ? "Project name" : "Project description";
  if (!project.writable) return value || fallback;
  if (draft === null) {
    return (
      <button type="button" className="project-field" onClick={() => setDraft(value)}>
        {value || <>{fallback}<span className="add-description">Add description</span></>}
      </button>
    );
  }
  return (
    <>
      <textarea
        ref={focusField}
        className="project-field"
        aria-label={label}
        rows={1}
        maxLength={limits[field]}
        value={draft}
        readOnly={pending}
        placeholder={title ? "Project name" : "Add description"}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (pending || e.nativeEvent.isComposing) return;
          if (e.key === "Escape") setDraft(null);
          if (e.key === "Enter" && (title || !e.shiftKey)) {
            e.preventDefault();
            e.currentTarget.blur();
          }
        }}
        onBlur={async () => {
          const next = draft.trim();
          if (pending) return;
          if ((title && !next) || next === value || await save({ [field]: next })) setDraft(null);
        }}
      />
      {error && <span role="alert" className="error-detail">{error}</span>}
    </>
  );
}

function focusField(element: HTMLTextAreaElement | null) {
  element?.focus();
}
