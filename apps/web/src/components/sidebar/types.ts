export interface Workspace {
  canCreateProject: boolean;
  id: string;
  name: string;
}
export interface Collection {
  id: string;
  name: string;
  workspaceId: string;
  defaultRole: string;
  writable: boolean;
  position: number;
}
