import { atom, read, update } from 'claude-code'
import type { Register, EngineInterface } from 'claude-code'

import type { GitInfo, IdleFolder, SessionRow, Snapshot } from '../types'

const PANE = 'session-map'
const SERVER = 'ccd_session_mgmt'
const REFRESH_MS = 60000
// When a session starts, the app connects its session tools a moment after the mod loads:
// until then list_sessions fails with this error, so the first refresh waits and retries.
const NOT_READY = /no connected MCP tool/
const STARTUP_TRIES = 30
const STARTUP_WAIT_MS = 1000

const snapshot = atom({ plugin: 'session-map', key: 'snapshot' } as const,
  { rows: [], git: {}, idle: [], root: '', at: 0, error: '' } as Snapshot, { shape: 'snapshot-3' })
// Whether side chats are listed as rows under their session.
const sides = atom({ plugin: 'session-map', key: 'sides' } as const, false, { shape: 'sides-1' })
// Table layout: what rows are grouped by, which groups are folded, which columns show in what order.
const groupBy = atom({ plugin: 'session-map', key: 'groupBy' } as const, 'folder', { shape: 'groupBy-1' })
const collapsed = atom({ plugin: 'session-map', key: 'collapsed' } as const, [] as string[], { shape: 'collapsed-1' })
const columns = atom({ plugin: 'session-map', key: 'columns' } as const,
  ['session', 'state', 'group', 'env', 'repo', 'folder', 'branch', 'pr', 'sides', 'active'] as string[], { shape: 'columns-2' })
const editCols = atom({ plugin: 'session-map', key: 'editCols' } as const, false, { shape: 'editCols-1' })
// Which sessions show: 'all', 'attention' (needs you or failed) or 'active' (not idle).
const filter = atom({ plugin: 'session-map', key: 'filter' } as const, 'all', { shape: 'filter-1' })

type Raw = Record<string, unknown>

function str(v: unknown): string {
  if (typeof v === 'string') return v
  if (typeof v === 'number') return String(v)
  return ''
}

function parseJson(result: { content: { type: string; text?: string }[]; structuredContent?: unknown }): unknown {
  if (result.structuredContent) return result.structuredContent
  const text = result.content.map(b => (b.type === 'text' ? b.text ?? '' : '')).join('')
  return JSON.parse(text)
}

function envOf(s: Raw, cwd: string): string {
  const id = str(s.sessionId)
  if (id.startsWith('session_') || s.isRemote === true) return 'Cloud'
  if (s.host || s.sshHost) return `SSH ${str(s.host ?? s.sshHost)}`
  if (cwd.includes('/scratch-workspaces/')) return 'Local · no folder'
  return 'Local'
}

function prLabel(s: Raw): string {
  if (!s.prNumber) return ''
  const state = s.prState ? ' ' + str(s.prState).toLowerCase() : ''
  return `PR #${str(s.prNumber)}${state}`
}

function stateOf(s: Raw): string {
  if (s.isArchived) return 'archived'
  if (str(s.state)) return str(s.state)
  return s.isRunning ? 'working' : 'idle'
}

function toRow(s: Raw, isSelf: boolean): SessionRow {
  const cwd = str(s.cwd)
  const group = s.group && typeof s.group === 'object' ? str((s.group as Raw).name) : ''
  const pr = prLabel(s)
  return {
    id: str(s.sessionId),
    title: str(s.title) || '(untitled)',
    cwd,
    env: envOf(s, cwd),
    state: stateOf(s),
    group,
    branch: str(s.branch ?? s.worktreeBranch ?? (s.worktree as Raw | undefined)?.branch),
    pr,
    startedBy: str(s.startedBy ?? s.parentSessionId ?? s.nestedUnder),
    sideChat: s.sideChat === true || /^btw:/i.test(str(s.title)),
    link: str(s.link),
    lastActive: str(s.lastActivityAt),
    isSelf,
  }
}

async function gitInfo($: EngineInterface, cwd: string): Promise<GitInfo> {
  const none: GitInfo = { isRepo: false, branch: '', remote: '', changed: 0, ahead: 0 }
  try {
    const run = (args: string[]) => $.process.run(['git', ...args], { cwd, timeoutMs: 4000 })
    const b = await run(['branch', '--show-current'])
    if (b.exitCode !== 0) return none
    const r = await run(['remote', 'get-url', 'origin'])
    const st = await run(['status', '--porcelain'])
    const ah = await run(['rev-list', '--count', '@{u}..HEAD'])
    const remote = r.exitCode === 0
      ? r.stdout.trim().replace(/^git@github\.com:|^https:\/\/github\.com\//, '').replace(/\.git$/, '')
      : ''
    return {
      isRepo: true,
      branch: b.stdout.trim() || '(detached)',
      remote,
      changed: st.stdout.split('\n').filter(Boolean).length,
      ahead: ah.exitCode === 0 ? Number(ah.stdout.trim()) || 0 : 0,
    }
  } catch {
    return none
  }
}

// Folders under ~/GitHub: each top-level folder, plus git repos nested up to 4 deep.
async function scanRoot($: EngineInterface): Promise<{ root: string; folders: { path: string; modified: string }[] }> {
  const script = 'R="$HOME/GitHub"; [ -d "$R" ] || exit 0; echo "$R"; '
    + '{ find "$R" -mindepth 1 -maxdepth 1 -type d ! -name ".*"; '
    + String.raw`find "$R" -mindepth 2 -maxdepth 4 -name .git -prune -exec dirname {} \; ; } | sort -u | `
    + 'while read -r d; do printf "%s\t%s\n" "$(stat -f %m "$d" 2>/dev/null || echo 0)" "$d"; done'
  const out = await $.process.run(['sh', '-c', script], { timeoutMs: 8000 })
  const lines = out.stdout.split('\n').filter(Boolean)
  const root = lines.shift() ?? ''
  const folders = lines.map(l => {
    const [m, ...rest] = l.split('\t')
    return { path: rest.join('\t'), modified: new Date(Number(m) * 1000).toISOString() }
  }).filter(f => f.path)
  return { root, folders }
}

// Git details for each local session folder (scratch folders and remote sessions are skipped).
async function gitForRows($: EngineInterface, rows: SessionRow[]): Promise<Record<string, GitInfo>> {
  const git: Record<string, GitInfo> = {}
  for (const cwd of new Set(rows.map(r => r.cwd))) {
    const local = rows.find(r => r.cwd === cwd)?.env.startsWith('Local')
    if (cwd && !cwd.includes('/scratch-workspaces/') && local) git[cwd] = await gitInfo($, cwd)
  }
  return git
}

// Folders under ~/GitHub that no session works in (or above, or below).
async function findIdleFolders($: EngineInterface, rows: SessionRow[], git: Record<string, GitInfo>):
  Promise<{ root: string; idle: IdleFolder[] }> {
  const idle: IdleFolder[] = []
  try {
    const scan = await scanRoot($)
    const used = rows.map(r => r.cwd).filter(Boolean)
    const touches = (p: string) => used.some(c => c === p || c.startsWith(p + '/') || p.startsWith(c + '/'))
    for (const f of scan.folders.slice(0, 80)) {
      if (touches(f.path)) continue
      idle.push({ path: f.path, modified: f.modified, git: git[f.path] ?? await gitInfo($, f.path) })
    }
    // A top-level folder whose nested repo is listed is just a container: drop it.
    const kept = idle.filter(f => f.git.isRepo || !idle.some(o => o.path.startsWith(f.path + '/')))
    kept.sort((a, b) => b.modified.localeCompare(a.modified))
    return { root: scan.root, idle: kept }
  } catch {
    // No ~/GitHub, or the scan failed: show nothing for it.
    return { root: '', idle: [] }
  }
}

// Reads the sessions into the snapshot. With `quiet`, a "session tools not connected yet" error
// writes nothing and returns false, so the caller can try again.
async function refresh($: EngineInterface, quiet = false): Promise<boolean> {
  try {
    const list = parseJson(await $.mcp.call(SERVER, 'list_sessions', { limit: 100 })) as Raw[]
    let self: Raw | undefined
    try {
      self = parseJson(await $.mcp.call(SERVER, 'get_session', { session_id: 'self' })) as Raw
    } catch {
      self = undefined
    }
    const rows = [...(self ? [toRow(self, true)] : []), ...list.map(s => toRow(s, false))]
    const git = await gitForRows($, rows)
    const { root, idle } = await findIdleFolders($, rows, git)
    const at = await $.clock.now()
    await update($, snapshot, () => ({ rows, git, idle, root, at, error: '' }))
    return true
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    if (quiet && NOT_READY.test(msg)) return false
    const at = await $.clock.now()
    await update($, snapshot, old => ({ ...old, at, error: msg }))
    return true
  }
}

// The first refresh of a session: retry each second while the session tools connect,
// then one plain refresh, which shows the error if they never came.
async function firstRefresh($: EngineInterface): Promise<void> {
  for (let i = 0; i < STARTUP_TRIES; i++) {
    if (await refresh($, true)) return
    await $.clock.sleep(STARTUP_WAIT_MS)
  }
  await refresh($)
}

function folderLabel(cwd: string): string {
  if (!cwd) return '(unknown folder)'
  if (cwd.includes('/scratch-workspaces/')) return 'No folder (temporary)'
  return cwd.replace(/^\/Users\/[^/]+/, '~')
}

function ago(iso: string, now: number): string {
  const t = Date.parse(iso)
  if (!t) return ''
  const m = Math.max(0, Math.round((now - t) / 60000))
  if (m < 60) return `${m}m ago`
  const h = Math.round(m / 60)
  return h < 48 ? `${h}h ago` : `${Math.round(h / 24)}d ago`
}


const STATE_LABEL: Record<string, string> = {
  needs_input: '🟠 Needs you',
  failed: '🔴 Failed',
  working: '🟢 Working',
  unread: '🔵 Unread',
  idle: '⚪ Idle',
  archived: '⚫ Archived',
}

const needsYou = (r: SessionRow) => r.state === 'needs_input' || r.state === 'failed'
const isActive = (r: SessionRow) => r.state !== 'idle' && r.state !== 'archived'
const SESSION_HOST = 'https://session.open/'

// Table cells: no pipes or line breaks.
const cell = (t: string) => t.replaceAll('|', String.raw`\|`).replace(/[\r\n]+/g, ' ').trim() || '—'
const linkText = (t: string) => cell(t).replace(/[[\]]/g, '')

// Sort order of states: needs you first, then working, unread, the rest.
const STATE_RANK: Record<string, number> = { needs_input: 0, failed: 0, working: 1, unread: 2 }
function rank(r: SessionRow): number {
  return STATE_RANK[r.state] ?? 3
}

function prStatus(pr: string): string {
  if (/merged/.test(pr)) return 'merged'
  if (/closed/.test(pr)) return 'closed'
  return 'open'
}

// A GitHub owner/name remote as a link, or '' if the remote isn't one.
function repoLink(remote: string): string {
  return /^[\w.-]+\/[\w.-]+$/.test(remote) ? `[${remote}](https://github.com/${remote})` : ''
}

function idleRepoCell(g: GitInfo): string {
  if (!g.isRepo) return 'Not a git repo'
  if (repoLink(g.remote)) return repoLink(g.remote)
  return g.remote ? cell(g.remote) : 'Local only (no remote)'
}

function idleStatus(g: GitInfo): string {
  if (!g.isRepo) return '—'
  const notes = [g.changed ? `${g.changed} uncommitted` : 'clean', g.ahead ? `${g.ahead} unpushed` : '']
  return notes.filter(Boolean).join(', ')
}

// One row of the "folders with no sessions" table.
function idleRow(f: IdleFolder, short: (p: string) => string, now: number): string {
  const g = f.git
  const branch = g.isRepo ? '`' + cell(g.branch) + '`' : '—'
  const path = '`' + cell(short(f.path)) + '`'
  return `| ${path} | ${idleRepoCell(g)} | ${branch} | ${idleStatus(g)} | ${ago(f.modified, now) || '—'} |`
}

export const register: Register = on => {
  let timer: { cancel: () => void } | undefined
  let starting = true // the timer stays quiet about not-connected-yet until the first refresh is done

  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'session-map', description: 'Open the live session map' })
    void $.ui.open({ id: PANE, title: 'Session map' })
    starting = true
    void firstRefresh($).finally(() => { starting = false })
    timer?.cancel()
    timer = await $.clock.every(REFRESH_MS, () => refresh($, starting))
    return next(e)
  })

  on('command.run', { command: 'session-map' }, async $ => {
    await $.ui.open({ id: PANE, title: 'Session map' })
    await refresh($)
    return { text: 'Session map opened.' }
  })

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button, Markdown } = $.ui.resolve(e)
    const snap = await read($, snapshot)
    const show = await read($, filter)
    const withSides = await read($, sides)
    const now = Date.now()
    const all = snap.rows
    const git = snap.git ?? {}
    const byId = new Map(all.map(r => [r.id, r]))

    // Side chats hang off their parent session.
    const sidesOf = new Map<string, SessionRow[]>()
    for (const r of all) {
      if (r.sideChat && r.startedBy && byId.has(r.startedBy)) {
        sidesOf.set(r.startedBy, [...(sidesOf.get(r.startedBy) ?? []), r])
      }
    }
    const isChild = (r: SessionRow) => r.sideChat && !!r.startedBy && byId.has(r.startedBy)
    // A session shows if it, or one of its side chats, matches the filter.
    const matchesFilter = (r: SessionRow) => {
      const tests: Record<string, (r: SessionRow) => boolean> = { attention: needsYou, active: isActive }
      const test = tests[show]
      if (!test) return true
      return test(r) || (sidesOf.get(r.id) ?? []).some(test)
    }
    const main = all
      .filter(r => !isChild(r))
      .filter(matchesFilter)
      .sort((a, b) =>
        (a.group || '~').localeCompare(b.group || '~') ||
        folderLabel(a.cwd).localeCompare(folderLabel(b.cwd)) ||
        rank(a) - rank(b) || b.lastActive.localeCompare(a.lastActive))

    const prLink = (r: SessionRow) => {
      if (!r.pr) return '—'
      const num = r.pr.match(/#(\d+)/)?.[1]
      const remote = git[r.cwd]?.remote
      return num && remote && repoLink(remote)
        ? `[#${num}](https://github.com/${remote}/pull/${num}) ${prStatus(r.pr)}`
        : cell(r.pr)
    }
    // The folder's GitHub repository (owner/name), read from its origin remote.
    const repoName = (r: SessionRow) => {
      const g = git[r.cwd]
      if (r.cwd.includes('/scratch-workspaces/')) return 'No repository'
      if (!g) return 'Not checked'
      if (!g.isRepo) return 'Not a git repo'
      return g.remote || 'Local only (no remote)'
    }
    const repoCell = (r: SessionRow) => repoLink(git[r.cwd]?.remote ?? '') || cell(repoName(r))
    const branchCell = (r: SessionRow) => {
      const g = git[r.cwd]
      if (r.branch) return `\`${cell(r.branch)}\``
      if (!g) return r.cwd.includes('/scratch-workspaces/') ? '—' : 'not checked'
      if (!g.isRepo) return 'not a repo'
      const notes = [g.changed ? `${g.changed} uncommitted` : '', g.ahead ? `${g.ahead} unpushed` : ''].filter(Boolean)
      return `\`${cell(g.branch)}\`${notes.length ? ' · ' + notes.join(', ') : ''}`
    }
    const sessionLink = (r: SessionRow, label: string) =>
      r.link ? `[${linkText(label)}](${SESSION_HOST}${encodeURIComponent(r.id)})` : linkText(label)
    const sidesCell = (r: SessionRow) => {
      const kids = sidesOf.get(r.id) ?? []
      if (!kids.length) return '—'
      const n = kids.filter(needsYou).length
      const note = n ? ` (${n} need you)` : ''
      return `${kids.length}${note}`
    }
    // A cell of a side chat's row: its title in the first column, its state and last-active time, blanks elsewhere.
    const sideRowCell = (c: string, i: number, k: SessionRow) => {
      if (i === 0) return `↳ ${sessionLink(k, k.title.replace(/^btw:\s*/i, '').slice(0, 70))}`
      if (c === 'state') return STATE_LABEL[k.state] ?? ''
      if (c === 'active') return ago(k.lastActive, now)
      return ''
    }

    // ---- columns
    const COLS: Record<string, { title: string; get: (r: SessionRow) => string }> = {
      session: { title: 'Session', get: r => sessionLink(r, `${r.title}${r.isSelf ? ' (this session)' : ''}`) },
      state: { title: 'State', get: r => STATE_LABEL[r.state] ?? cell(r.state) },
      group: { title: 'Group', get: r => cell(r.group || 'Ungrouped') },
      env: { title: 'Environment', get: r => cell(r.env) },
      repo: { title: 'Repository', get: repoCell },
      folder: { title: 'Folder', get: r => r.cwd.includes('/scratch-workspaces/') ? 'No folder (temporary)' : `\`${cell(folderLabel(r.cwd))}\`` },
      branch: { title: 'Branch', get: branchCell },
      pr: { title: 'PR', get: prLink },
      sides: { title: 'Side chats', get: sidesCell },
      active: { title: 'Last active', get: r => ago(r.lastActive, now) || '—' },
    }
    const col = (c: string) => COLS[c] ?? { title: c, get: () => '' }
    const order = (await read($, columns)).filter(c => COLS[c])
    const hidden = Object.keys(COLS).filter(c => !order.includes(c))
    const by = await read($, groupBy)
    const folded = new Set(await read($, collapsed))
    const editing = await read($, editCols)
    const visible = order.filter(c => c !== by) // the grouped field is already in the section header

    // ---- grouping
    const byFolder = { title: 'Folder', key: (r: SessionRow) => r.cwd.includes('/scratch-workspaces/') ? 'No folder (temporary)' : folderLabel(r.cwd) }
    const GROUPS: Record<string, { title: string; key: (r: SessionRow) => string }> = {
      none: { title: 'None', key: () => 'All sessions' },
      folder: byFolder,
      repo: { title: 'Repository', key: r => repoName(r) },
      branch: { title: 'Branch', key: r => r.branch || (git[r.cwd]?.isRepo && git[r.cwd]?.branch) || 'No branch' },
      group: { title: 'Group', key: r => r.group || 'Ungrouped' },
      env: { title: 'Environment', key: r => r.env },
      state: { title: 'State', key: r => STATE_LABEL[r.state] ?? r.state },
    }
    const grouper = GROUPS[by] ?? byFolder
    const sections = new Map<string, SessionRow[]>()
    for (const r of main) {
      const k = grouper.key(r)
      sections.set(k, [...(sections.get(k) ?? []), r])
    }
    const sectionKeys = [...sections.keys()].sort((a, b) =>
      Math.min(...sections.get(a)!.map(rank)) - Math.min(...sections.get(b)!.map(rank)) || a.localeCompare(b))

    const tableFor = (rows: SessionRow[]) => {
      const out = [
        '| ' + visible.map(c => col(c).title).join(' | ') + ' |',
        '|' + visible.map(() => '---').join('|') + '|',
      ]
      for (const r of rows) {
        out.push('| ' + visible.map(c => col(c).get(r)).join(' | ') + ' |')
        if (withSides) {
          for (const k of (sidesOf.get(r.id) ?? []).sort((a, b) => b.lastActive.localeCompare(a.lastActive))) {
            out.push('| ' + visible.map((c, i) => sideRowCell(c, i, k)).join(' | ') + ' |')
          }
        }
      }
      return out.join('\n')
    }
    const setOrder = (next: string[]) => update($, columns, () => next)
    const move = (c: string, d: number) => {
      const i = order.indexOf(c), j = i + d
      if (j < 0 || j >= order.length) return
      const next = [...order]
      next.splice(j, 0, ...next.splice(i, 1))
      return setOrder(next)
    }

    const count = (f: (r: SessionRow) => boolean) => all.filter(f).length
    const summary = `**${main.length}** sessions · **${count(needsYou)}** need you · **${count(r => r.state === 'working')}** working · `
      + `**${new Set(all.filter(r => !r.cwd.includes('/scratch-workspaces/')).map(r => r.cwd)).size}** project folders · `
      + `updated ${snap.at ? ago(new Date(snap.at).toISOString(), now) : 'never'}`

    const chip = (id: string, label: string) => (
      <Button key={`show-${id}`} variant={show === id ? 'primary' : undefined}
        onPress={() => update($, filter, () => id)}>{label}</Button>
    )

    const press = (link: { href: string }) => {
      if (!link.href.startsWith(SESSION_HOST)) return
      const row = byId.get(decodeURIComponent(link.href.slice(SESSION_HOST.length)))
      return row?.link ? $.process.run(['open', row.link]) : undefined
    }
    const toggleFold = (id: string) =>
      update($, collapsed, ids => (ids.includes(id) ? ids.filter(x => x !== id) : [...ids, id]))
    const sessionHrefs = (rows: SessionRow[]) =>
      rows.flatMap(r => [r, ...(sidesOf.get(r.id) ?? [])]).map(r => `${SESSION_HOST}${encodeURIComponent(r.id)}`)

    return (
      <Box flexDirection="column" gap={1}>
        <Box flexDirection="row" justifyContent="space-between" alignItems="center" flexWrap="wrap" gap={1}>
          <Box flexDirection="row" gap={1} alignItems="center" flexWrap="wrap">
            <Text dimColor>Show</Text>
            {chip('all', 'All')}
            {chip('attention', 'Needs you')}
            {chip('active', 'Active')}
            <Button key="toggle-sides" variant={withSides ? 'primary' : undefined}
              onPress={() => update($, sides, v => !v)}>{withSides ? 'Hide side chats' : 'Show side chats'}</Button>
          </Box>
          <Button key="refresh" onPress={() => refresh($)}>Refresh</Button>
        </Box>

        <Box flexDirection="row" gap={1} alignItems="center" flexWrap="wrap">
          <Text dimColor>Group by</Text>
          {Object.entries(GROUPS).map(([id, g]) => (
            <Button key={`by-${id}`} variant={by === id ? 'primary' : undefined}
              onPress={() => update($, groupBy, () => id)}>{g.title}</Button>
          ))}
          <Button key="edit-cols" variant={editing ? 'primary' : undefined}
            onPress={() => update($, editCols, v => !v)}>{editing ? 'Done' : 'Columns…'}</Button>
        </Box>

        {editing && (
          <Box flexDirection="column" borderStyle="round" borderColor="promptBorder" padding={1} gap={0.5}>
            <Text dimColor>Order and visibility of columns (top = leftmost)</Text>
            {order.map((c, i) => (
              <Box key={`col-${c}`} flexDirection="row" justifyContent="space-between" alignItems="center" gap={1}>
                <Text>{i + 1}. {col(c).title}{c === by ? '  (shown as group heading)' : ''}</Text>
                <Box flexDirection="row" gap={1}>
                  <Button key={`up-${c}`} onPress={() => move(c, -1)}>↑</Button>
                  <Button key={`down-${c}`} onPress={() => move(c, 1)}>↓</Button>
                  <Button key={`hide-${c}`} onPress={() => setOrder(order.filter(x => x !== c))}>Hide</Button>
                </Box>
              </Box>
            ))}
            {hidden.length > 0 && (
              <Box flexDirection="row" gap={1} alignItems="center" flexWrap="wrap">
                <Text dimColor>Hidden:</Text>
                {hidden.map(c => (
                  <Button key={`show-col-${c}`} onPress={() => setOrder([...order, c])}>+ {col(c).title}</Button>
                ))}
              </Box>
            )}
            <Button key="reset-cols" onPress={() => setOrder(['session', 'state', 'group', 'env', 'repo', 'folder', 'branch', 'pr', 'sides', 'active'])}>Reset columns</Button>
          </Box>
        )}

        {snap.error && <Text color="error">Could not read sessions: {snap.error}</Text>}
        <Markdown key="summary" text={summary} dimColor />
        {main.length === 0 && <Text dimColor>{snap.at ? 'No sessions match.' : 'Loading…'}</Text>}
        {sectionKeys.length > 1 && (
          <Box flexDirection="row" gap={1}>
            <Button key="expand-all" onPress={() => update($, collapsed, () => [])}>Expand all</Button>
            <Button key="collapse-all" onPress={() => update($, collapsed, () => sectionKeys.map(k => `${by}:${k}`))}>Collapse all</Button>
          </Box>
        )}
        {sectionKeys.map(k => {
          const rows = sections.get(k)!
          const id = `${by}:${k}`
          const isOpen = !folded.has(id)
          const need = rows.filter(needsYou).length
          return (
            <Box key={`sec-${id}`} flexDirection="column" gap={0.5}>
              {by !== 'none' && (
                <Button key={`fold-${id}`} plain onPress={() => toggleFold(id)}>
                  <Text bold>
                    {isOpen ? '▾' : '▸'} {grouper.title}: {k}
                    <Text dimColor>  ({rows.length} session{rows.length === 1 ? '' : 's'}{need ? `, ${need} need you` : ''})</Text>
                  </Text>
                </Button>
              )}
              {isOpen && visible.length > 0 && (
                <Markdown key={`table-${id}`} text={tableFor(rows)}
                  pressableLinks={sessionHrefs(rows)} onLinkPress={press} />
              )}
            </Box>
          )
        })}

        {(snap.idle ?? []).length > 0 && (() => {
          const id = 'idle-folders'
          const isOpen = !folded.has(id)
          const list = snap.idle
          const home = (snap.root || '').replace(/\/GitHub$/, '')
          const short = (p: string) => (home ? p.replace(home, '~') : p)
          const table = [
            '| Folder | Repository | Branch | Status | Last changed |',
            '|---|---|---|---|---|',
            ...list.map(f => idleRow(f, short, now)),
          ].join('\n')
          return (
            <Box key="sec-idle" flexDirection="column" gap={0.5}>
              <Button key="fold-idle" plain onPress={() => toggleFold(id)}>
                <Text bold>
                  {isOpen ? '▾' : '▸'} Folders in {short(snap.root)} with no sessions
                  <Text dimColor>  ({list.length})</Text>
                </Text>
              </Button>
              {isOpen && <Markdown key="table-idle" text={table} />}
            </Box>
          )
        })()}
      </Box>
    )
  })
}
