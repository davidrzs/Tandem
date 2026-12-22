-- Personal 1-click project access links + project-scoped guest isolation.
-- Guests (workspace_members.role = 'guest') are real Better Auth accounts that
-- NEVER inherit collections.default_role: they only see and edit projects where
-- they hold an explicit collection_permissions grant, and cannot create new
-- top-level collections.
CREATE TABLE "project_access_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"collection_id" uuid NOT NULL,
	"workspace_id" uuid NOT NULL,
	"user_id" text NOT NULL,
	"token" text NOT NULL,
	"created_by" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_access_links_token_unique" UNIQUE("token"),
	CONSTRAINT "project_access_links_collection_user_unique" UNIQUE("collection_id","user_id")
);--> statement-breakpoint
ALTER TABLE "project_access_links" ADD CONSTRAINT "project_access_links_collection_id_collections_id_fk" FOREIGN KEY ("collection_id") REFERENCES "public"."collections"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_access_links" ADD CONSTRAINT "project_access_links_workspace_id_workspaces_id_fk" FOREIGN KEY ("workspace_id") REFERENCES "public"."workspaces"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "project_access_links_collection_idx" ON "project_access_links" USING btree ("collection_id");--> statement-breakpoint
CREATE OR REPLACE FUNCTION app_readable_collections() RETURNS SETOF uuid LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public AS $$
  SELECT c.id FROM collections c
  WHERE c.workspace_id IN (SELECT app_current_workspaces())
    AND c.deleted_at IS NULL
    AND (
      EXISTS (SELECT 1 FROM workspace_members m WHERE m.workspace_id = c.workspace_id AND m.user_id = current_setting('app.user_id', true) AND m.role IN ('owner','admin'))
      OR (
        c.default_role IN ('read','read_write')
        AND NOT EXISTS (SELECT 1 FROM workspace_members m WHERE m.workspace_id = c.workspace_id AND m.user_id = current_setting('app.user_id', true) AND m.role = 'guest')
      )
      OR EXISTS (SELECT 1 FROM collection_permissions p WHERE p.collection_id = c.id AND p.role IN ('read','read_write') AND (
            (p.principal_type = 'user' AND p.principal_id = current_setting('app.user_id', true))
         OR (p.principal_type = 'group' AND p.principal_id IN (SELECT group_id::text FROM group_members WHERE user_id = current_setting('app.user_id', true)))
      ))
    )
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION app_writable_collections() RETURNS SETOF uuid LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public AS $$
  SELECT c.id FROM collections c
  WHERE c.workspace_id IN (SELECT app_current_workspaces())
    AND c.deleted_at IS NULL
    AND (
      EXISTS (SELECT 1 FROM workspace_members m WHERE m.workspace_id = c.workspace_id AND m.user_id = current_setting('app.user_id', true) AND m.role IN ('owner','admin'))
      OR (
        c.default_role = 'read_write'
        AND NOT EXISTS (SELECT 1 FROM workspace_members m WHERE m.workspace_id = c.workspace_id AND m.user_id = current_setting('app.user_id', true) AND m.role = 'guest')
      )
      OR EXISTS (SELECT 1 FROM collection_permissions p WHERE p.collection_id = c.id AND p.role = 'read_write' AND (
            (p.principal_type = 'user' AND p.principal_id = current_setting('app.user_id', true))
         OR (p.principal_type = 'group' AND p.principal_id IN (SELECT group_id::text FROM group_members WHERE user_id = current_setting('app.user_id', true)))
      ))
    )
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION app_can_read_collection(cid uuid, wsid uuid, droll text) RETURNS boolean LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public AS $$
  SELECT wsid IN (SELECT app_current_workspaces()) AND (
    EXISTS (SELECT 1 FROM workspace_members m WHERE m.workspace_id = wsid AND m.user_id = current_setting('app.user_id', true) AND m.role IN ('owner','admin'))
    OR (
      droll IN ('read','read_write')
      AND NOT EXISTS (SELECT 1 FROM workspace_members m WHERE m.workspace_id = wsid AND m.user_id = current_setting('app.user_id', true) AND m.role = 'guest')
    )
    OR EXISTS (SELECT 1 FROM collection_permissions p WHERE p.collection_id = cid AND p.role IN ('read','read_write') AND (
          (p.principal_type = 'user' AND p.principal_id = current_setting('app.user_id', true))
       OR (p.principal_type = 'group' AND p.principal_id IN (SELECT group_id::text FROM group_members WHERE user_id = current_setting('app.user_id', true)))
    ))
  )
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION app_can_write_collection(cid uuid, wsid uuid, droll text) RETURNS boolean LANGUAGE sql SECURITY DEFINER STABLE SET search_path = public AS $$
  SELECT wsid IN (SELECT app_current_workspaces()) AND (
    EXISTS (SELECT 1 FROM workspace_members m WHERE m.workspace_id = wsid AND m.user_id = current_setting('app.user_id', true) AND m.role IN ('owner','admin'))
    OR (
      droll = 'read_write'
      AND NOT EXISTS (SELECT 1 FROM workspace_members m WHERE m.workspace_id = wsid AND m.user_id = current_setting('app.user_id', true) AND m.role = 'guest')
    )
    OR EXISTS (SELECT 1 FROM collection_permissions p WHERE p.collection_id = cid AND p.role = 'read_write' AND (
          (p.principal_type = 'user' AND p.principal_id = current_setting('app.user_id', true))
       OR (p.principal_type = 'group' AND p.principal_id IN (SELECT group_id::text FROM group_members WHERE user_id = current_setting('app.user_id', true)))
    ))
  )
$$;--> statement-breakpoint
DROP POLICY "collections_insert" ON "collections";--> statement-breakpoint
CREATE POLICY "collections_insert" ON "collections" FOR INSERT WITH CHECK (
  "workspace_id" IN (
    SELECT workspace_id FROM workspace_members
    WHERE user_id = current_setting('app.user_id', true) AND role <> 'guest'
  )
);
