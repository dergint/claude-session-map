export type SessionRow = {
  id: string
  title: string
  cwd: string
  env: string
  state: string
  group: string
  branch: string
  pr: string
  startedBy: string
  sideChat: boolean
  link: string
  lastActive: string
  isSelf: boolean
}

export type GitInfo = { isRepo: boolean; branch: string; remote: string; changed: number; ahead: number }

export type IdleFolder = { path: string; git: GitInfo; modified: string }

export type Snapshot = { rows: SessionRow[]; git: Record<string, GitInfo>; idle: IdleFolder[]; root: string; at: number; error: string }

declare module 'claude-code' {
  interface PluginState {
    'session-map': { snapshot: Shaped<Snapshot>; view: Shaped<string>; filter: Shaped<string>; expanded: Shaped<string[]>; sides: Shaped<boolean>; groupBy: Shaped<string>; collapsed: Shaped<string[]>; columns: Shaped<string[]>; editCols: Shaped<boolean> }
  }
}
