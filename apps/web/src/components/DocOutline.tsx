import { useState, type CSSProperties, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { useAppContext } from "../App.js";
import { friendlyError } from "../errors.js";
import { trpc } from "../trpc.js";
import { Icon } from "./Icon.js";
import {
  displayTitle,
  documentCount,
  findDocument,
  nextSort,
  outlineRows,
  type DocumentNode,
  type OutlineSort,
  type SortKey,
} from "./outline.js";
import { formatValue, propertyColumns } from "./properties.js";
import { timeAgo } from "./time.js";
import { useToast } from "./toast.js";
import { useCreateDocument } from "./useCreateDocument.js";

const COLUMNS: { key: SortKey; label: string }[] = [
  { key: "name", label: "Name" },
  { key: "pages", label: "Pages" },
  { key: "updated", label: "Updated" },
];

/** Filterable, sortable folder table of a document tree; nested rows start
 * folded. View state lasts for the session only. `parentId` files new pages
 * under that document, otherwise at the top of the collection. */
export function DocOutline({
  nodes,
  collectionId,
  parentId,
  canEdit,
}: {
  nodes: DocumentNode[];
  collectionId: string;
  parentId?: string;
  canEdit: boolean;
}) {
  const [dialog, setDialog] = useState<ReactNode>(null);
  const createDocument = useCreateDocument(setDialog);
  const [details, setDetails] = useState(false);
  const workspaceId = useAppContext().collections.find((c) => c.id === collectionId)?.workspaceId;
  const fields = trpc.types.fields.useQuery({ workspaceId: workspaceId ?? "" }, { enabled: details && !!workspaceId });
  const toast = useToast();
  const create = (templateId?: string | null) =>
    void createDocument(collectionId, parentId, templateId).catch((e) => toast(friendlyError(e), "danger"));
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(new Set());
  const [sort, setSort] = useState<OutlineSort | null>(null);
  const [filter, setFilter] = useState("");
  const properties = propertyColumns(nodes, fields.data ?? []);
  const columns = [
    COLUMNS[0]!,
    ...properties.map((f) => ({ key: `field:${f.id}` as SortKey, label: f.label })),
    ...COLUMNS.slice(1),
  ];
  const rows = outlineRows(nodes, { expanded, sort: details ? sort : null, filter: details ? filter : "" }, properties);
  const filtering = filter.trim() !== "";
  const count = documentCount(nodes);

  const toggle = (id: string) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (!next.delete(id)) next.add(id);
      return next;
    });

  return (
    <div className="outline-panel">
      <div className="project-pages-head">
        <h2>Pages</h2>
        <button type="button" className="sub-pages-add" aria-pressed={details} onClick={() => setDetails(!details)}>
          {details ? "List" : "Details"}
        </button>
        {canEdit && (
          <button type="button" className="sub-pages-add" onClick={() => create()}>
            <Icon name="plus" size={14} /> {parentId ? "New subpage" : "New page"}
          </button>
        )}
      </div>
      {dialog}
      {!details ? (
        <ul className="sub-pages-list" aria-label="Pages">
          {rows.map(({ node, depth, hasChildren, expanded: open }) => {
            const title = displayTitle(node);
            return (
              <li key={node.id} className="project-page-item" style={{ "--depth": depth } as CSSProperties}>
                {hasChildren && (
                  <button
                    type="button"
                    className="outline-twist"
                    aria-expanded={open}
                    aria-label={`${open ? "Collapse" : "Expand"} ${title}`}
                    onClick={() => toggle(node.id)}
                  >
                    <Icon name="chevron" size={14} className={"twist" + (open ? " open" : "")} />
                  </button>
                )}
                <Link to={`/d/${node.id}`} className="sub-page-row" title={title}>
                  <Icon name={hasChildren ? "folder" : "page"} size={16} className="sub-page-icon" />
                  <span className="sub-page-title">{title}</span>
                  <span className="sub-page-time">{timeAgo(node.updatedAt)}</span>
                </Link>
              </li>
            );
          })}
          {!rows.length && <li className="home-empty">No pages yet</li>}
        </ul>
      ) : (
        <div className="outline-details">
          <div className="outline-bar">
            <span className="outline-label">Contents</span>
            <span className="outline-count">
              {count} page{count === 1 ? "" : "s"}
            </span>
            <input
              type="search"
              className="outline-filter"
              placeholder="Filter pages…"
              aria-label="Filter pages"
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
          </div>
          <table className="outline-table">
            <thead>
              <tr>
                {columns.map(({ key, label }) => {
                  const active = sort?.key === key ? sort.dir : null;
                  return (
                    <th
                      key={key}
                      className={key.startsWith("field:") ? "outline-col-field" : `outline-col-${key}`}
                      aria-sort={active === "asc" ? "ascending" : active === "desc" ? "descending" : undefined}
                    >
                      <button type="button" onClick={() => setSort(nextSort(sort, key))}>
                        {label}
                        {active && <span aria-hidden="true">{active === "asc" ? " ↑" : " ↓"}</span>}
                      </button>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {rows.map(({ node, depth, hasChildren, descendants, expanded: open }) => {
                const title = displayTitle(node);
                return (
                  <tr key={node.id}>
                    <td>
                      <div className="outline-name" style={{ "--depth": depth } as CSSProperties}>
                        {hasChildren ? (
                          <button
                            type="button"
                            className="outline-twist"
                            aria-expanded={open}
                            aria-label={`${open ? "Collapse" : "Expand"} ${title}`}
                            disabled={filtering}
                            onClick={() => toggle(node.id)}
                          >
                            <Icon name="chevron" size={14} className={"twist" + (open ? " open" : "")} />
                          </button>
                        ) : (
                          <span className="outline-twist" aria-hidden="true" />
                        )}
                        <Icon name={hasChildren ? "folder" : "page"} size={15} className="outline-icon" />
                        <Link to={`/d/${node.id}`} className="outline-link" title={title}>
                          {title}
                        </Link>
                      </div>
                    </td>
                    {properties.map((f) => {
                      const text = formatValue(f, node.properties[f.id]);
                      return (
                        <td key={f.id} className="outline-field" title={text || undefined}>
                          {text}
                        </td>
                      );
                    })}
                    <td className="outline-pages">{hasChildren ? descendants : "—"}</td>
                    <td className="outline-updated">{timeAgo(node.updatedAt)}</td>
                  </tr>
                );
              })}
              {rows.length === 0 && (
                <tr>
                  <td colSpan={columns.length} className="outline-empty">
                    {filtering ? "No pages match" : "No documents yet"}
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/** Outline-style lightweight subpages list at the bottom of a parent document.
 * Renders nothing for a document without children. */
export function SubPages({
  docId,
  collectionId,
  canEdit,
}: {
  docId: string;
  collectionId: string;
  canEdit: boolean;
}) {
  const [dialog, setDialog] = useState<ReactNode>(null);
  const createDocument = useCreateDocument(setDialog);
  const toast = useToast();
  const tree = trpc.documents.tree.useQuery({ collectionId });
  const children = (tree.data && findDocument(tree.data, docId)?.children) ?? [];
  if (children.length === 0) return null;
  const create = () =>
    void createDocument(collectionId, docId).catch((e) => toast(friendlyError(e), "danger"));
  return (
    <section className="sub-pages" aria-label="Subpages">
      <div className="sub-pages-head">
        <span>Subpages</span>
        {canEdit && (
          <button type="button" className="sub-pages-add" onClick={create}>
            <Icon name="plus" size={13} />
            New subpage
          </button>
        )}
      </div>
      {dialog}
      <ul className="sub-pages-list">
        {children.map((child) => (
          <li key={child.id}>
            <Link to={`/d/${child.id}`} className="sub-page-row">
              <Icon
                name={child.children.length > 0 ? "folder" : "page"}
                size={15}
                className="sub-page-icon"
              />
              <span className="sub-page-title">{displayTitle(child)}</span>
              {child.children.length > 0 && (
                <span className="sub-page-count">{child.children.length}</span>
              )}
              <span className="sub-page-time">{timeAgo(child.updatedAt)}</span>
            </Link>
          </li>
        ))}
      </ul>
    </section>
  );
}
