import { atom, read, update } from 'claude-code'
import type { Register, EngineInterface, RenderChildren } from 'claude-code'

import type { GitInfo, IdleFolder, SessionRow, Snapshot } from '../types'

const PANE = 'session-map'
const SERVER = 'ccd_session_mgmt'
const REFRESH_MS = 20000

const snapshot = atom({ plugin: 'session-map', key: 'snapshot' } as const,
  { rows: [], git: {}, idle: [], root: '', at: 0, error: '' } as Snapshot, { shape: 'snapshot-3' })
// How cards are grouped: 'folder', 'env' or 'group'.
const view = atom({ plugin: 'session-map', key: 'view' } as const, 'folder', { shape: 'view-1' })
// Which sessions show: 'all', 'attention' (needs you or failed) or 'active' (not idle).
// Sessions whose side chats are shown, by id.
const expanded = atom({ plugin: 'session-map', key: 'expanded' } as const, [] as string[], { shape: 'expanded-1' })
// Whether side chats are listed as rows under their session.
const sides = atom({ plugin: 'session-map', key: 'sides' } as const, false, { shape: 'sides-1' })
// Table layout: what rows are grouped by, which groups are folded, which columns show in what order.
const groupBy = atom({ plugin: 'session-map', key: 'groupBy' } as const, 'folder', { shape: 'groupBy-1' })
const collapsed = atom({ plugin: 'session-map', key: 'collapsed' } as const, [] as string[], { shape: 'collapsed-1' })
const columns = atom({ plugin: 'session-map', key: 'columns' } as const,
  ['session', 'state', 'group', 'env', 'repo', 'folder', 'branch', 'pr', 'sides', 'active'] as string[], { shape: 'columns-2' })
const editCols = atom({ plugin: 'session-map', key: 'editCols' } as const, false, { shape: 'editCols-1' })
const filter = atom({ plugin: 'session-map', key: 'filter' } as const, 'all', { shape: 'filter-1' })

type Raw = Record<string, unknown>

function str(v: unknown): string {
  return typeof v === 'string' ? v : typeof v === 'number' ? String(v) : ''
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

function toRow(s: Raw, isSelf: boolean): SessionRow {
  const cwd = str(s.cwd)
  const group = s.group && typeof s.group === 'object' ? str((s.group as Raw).name) : ''
  const pr = s.prNumber ? `PR #${str(s.prNumber)}${s.prState ? ' ' + str(s.prState).toLowerCase() : ''}` : ''
  return {
    id: str(s.sessionId),
    title: str(s.title) || '(untitled)',
    cwd,
    env: envOf(s, cwd),
    state: s.isArchived ? 'archived' : str(s.state) || (s.isRunning ? 'working' : 'idle'),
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
    + 'find "$R" -mindepth 2 -maxdepth 4 -name .git -prune -exec dirname {} \\; ; } | sort -u | '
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

async function refresh($: EngineInterface): Promise<void> {
  try {
    const list = parseJson(await $.mcp.call(SERVER, 'list_sessions', { limit: 100 })) as Raw[]
    let self: Raw | undefined
    try {
      self = parseJson(await $.mcp.call(SERVER, 'get_session', { session_id: 'self' })) as Raw
    } catch {
      self = undefined
    }
    const rows = [...(self ? [toRow(self, true)] : []), ...list.map(s => toRow(s, false))]
    const git: Record<string, GitInfo> = {}
    for (const cwd of new Set(rows.map(r => r.cwd))) {
      if (cwd && !cwd.includes('/scratch-workspaces/') && rows.find(r => r.cwd === cwd)?.env.startsWith('Local')) git[cwd] = await gitInfo($, cwd)
    }
    // Folders under ~/GitHub that no session works in (or above, or below).
    const idle: IdleFolder[] = []
    let root = ''
    try {
      const scan = await scanRoot($)
      root = scan.root
      const used = rows.map(r => r.cwd).filter(Boolean)
      const touches = (p: string) => used.some(c => c === p || c.startsWith(p + '/') || p.startsWith(c + '/'))
      for (const f of scan.folders.slice(0, 80)) {
        if (touches(f.path)) continue
        idle.push({ path: f.path, modified: f.modified, git: git[f.path] ?? await gitInfo($, f.path) })
      }
      // A top-level folder whose nested repo is listed is just a container: drop it.
      for (let i = idle.length - 1; i >= 0; i--) {
        const p = idle[i].path
        if (!idle[i].git.isRepo && idle.some(o => o.path.startsWith(p + '/'))) idle.splice(i, 1)
      }
      idle.sort((a, b) => b.modified.localeCompare(a.modified))
    } catch {
      // No ~/GitHub, or the scan failed: show nothing for it.
    }
    const at = await $.clock.now()
    await update($, snapshot, () => ({ rows, git, idle, root, at, error: '' }))
  } catch (err) {
    const at = await $.clock.now()
    const msg = err instanceof Error ? err.message : String(err)
    await update($, snapshot, old => ({ ...old, at, error: msg }))
  }
}

function folderLabel(cwd: string): string {
  if (!cwd) return '(unknown folder)'
  if (cwd.includes('/scratch-workspaces/')) return 'No folder (temporary)'
  return cwd.replace(/^\/Users\/[^/]+/, '~')
}

function keyOf(row: SessionRow, by: string): string {
  if (by === 'env') return row.env
  if (by === 'group') return row.group || 'Ungrouped'
  return folderLabel(row.cwd)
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
const cell = (t: string) => t.replace(/\|/g, '\\|').replace(/[\r\n]+/g, ' ').trim() || '—'
const linkText = (t: string) => cell(t).replace(/[[\]]/g, '')

function rank(r: SessionRow): number {
  return needsYou(r) ? 0 : r.state === 'working' ? 1 : r.state === 'unread' ? 2 : 3
}

export const register: Register = on => {
  let timer: { cancel: () => void } | undefined

  on('session.start', async ($, e, next) => {
    await $.command.register({ name: 'session-map', description: 'Open the live session map' })
    void $.ui.open({ id: PANE, title: 'Session map' })
    void refresh($)
    timer?.cancel()
    timer = await $.clock.every(REFRESH_MS, () => refresh($))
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
    const main = all
      .filter(r => !isChild(r))
      .filter(r => (show === 'attention' ? needsYou(r) || (sidesOf.get(r.id) ?? []).some(needsYou)
        : show === 'active' ? isActive(r) || (sidesOf.get(r.id) ?? []).some(isActive) : true))
      .sort((a, b) =>
        (a.group || '~').localeCompare(b.group || '~') ||
        folderLabel(a.cwd).localeCompare(folderLabel(b.cwd)) ||
        rank(a) - rank(b) || b.lastActive.localeCompare(a.lastActive))

    const prLink = (r: SessionRow) => {
      if (!r.pr) return '—'
      const num = r.pr.match(/#(\d+)/)?.[1]
      const remote = git[r.cwd]?.remote
      const status = /merged/.test(r.pr) ? 'merged' : /closed/.test(r.pr) ? 'closed' : 'open'
      return num && remote && /^[\w.-]+\/[\w.-]+$/.test(remote)
        ? `[#${num}](https://github.com/${remote}/pull/${num}) ${status}`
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
    const repoCell = (r: SessionRow) => {
      const remote = git[r.cwd]?.remote ?? ''
      return /^[\w.-]+\/[\w.-]+$/.test(remote)
        ? `[${remote}](https://github.com/${remote})`
        : cell(repoName(r))
    }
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
      sides: { title: 'Side chats', get: r => {
        const kids = sidesOf.get(r.id) ?? []
        const n = kids.filter(needsYou).length
        return kids.length ? `${kids.length}${n ? ` (${n} need you)` : ''}` : '—'
      } },
      active: { title: 'Last active', get: r => ago(r.lastActive, now) || '—' },
    }
    const order = (await read($, columns)).filter(c => COLS[c])
    const hidden = Object.keys(COLS).filter(c => !order.includes(c))
    const by = await read($, groupBy)
    const folded = new Set(await read($, collapsed))
    const editing = await read($, editCols)
    const visible = order.filter(c => c !== by) // the grouped field is already in the section header

    // ---- grouping
    const GROUPS: Record<string, { title: string; key: (r: SessionRow) => string }> = {
      none: { title: 'None', key: () => 'All sessions' },
      folder: { title: 'Folder', key: r => r.cwd.includes('/scratch-workspaces/') ? 'No folder (temporary)' : folderLabel(r.cwd) },
      repo: { title: 'Repository', key: r => repoName(r) },
      branch: { title: 'Branch', key: r => r.branch || (git[r.cwd]?.isRepo ? git[r.cwd].branch : 'No branch') },
      group: { title: 'Group', key: r => r.group || 'Ungrouped' },
      env: { title: 'Environment', key: r => r.env },
      state: { title: 'State', key: r => STATE_LABEL[r.state] ?? r.state },
    }
    const grouper = GROUPS[by] ?? GROUPS.folder
    const sections = new Map<string, SessionRow[]>()
    for (const r of main) {
      const k = grouper.key(r)
      sections.set(k, [...(sections.get(k) ?? []), r])
    }
    const sectionKeys = [...sections.keys()].sort((a, b) =>
      Math.min(...sections.get(a)!.map(rank)) - Math.min(...sections.get(b)!.map(rank)) || a.localeCompare(b))

    const tableFor = (rows: SessionRow[]) => {
      const out = [
        '| ' + visible.map(c => COLS[c].title).join(' | ') + ' |',
        '|' + visible.map(() => '---').join('|') + '|',
      ]
      for (const r of rows) {
        out.push('| ' + visible.map(c => COLS[c].get(r)).join(' | ') + ' |')
        if (withSides) {
          for (const k of (sidesOf.get(r.id) ?? []).sort((a, b) => b.lastActive.localeCompare(a.lastActive))) {
            out.push('| ' + visible.map((c, i) =>
              i === 0 ? `↳ ${sessionLink(k, k.title.replace(/^btw:\s*/i, '').slice(0, 70))}`
                : c === 'state' ? (STATE_LABEL[k.state] ?? '') : c === 'active' ? ago(k.lastActive, now) : '').join(' | ') + ' |')
          }
        }
      }
      return out.join('\n')
    }
    const setOrder = (next: string[]) => update($, columns, () => next)
    const move = (c: string, d: number) => {
      const i = order.indexOf(c), j = i + d
      if (j < 0 || j >= order.length) return
      const next = [...order];
      [next[i], next[j]] = [next[j], next[i]]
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
                <Text>{i + 1}. {COLS[c].title}{c === by ? '  (shown as group heading)' : ''}</Text>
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
                  <Button key={`show-col-${c}`} onPress={() => setOrder([...order, c])}>+ {COLS[c].title}</Button>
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
                <Button key={`fold-${id}`} plain onPress={() =>
                  update($, collapsed, ids => (ids.includes(id) ? ids.filter(x => x !== id) : [...ids, id]))}>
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
            ...list.map(f => {
              const g = f.git
              const repo = !g.isRepo ? 'Not a git repo'
                : /^[\w.-]+\/[\w.-]+$/.test(g.remote) ? `[${g.remote}](https://github.com/${g.remote})`
                : g.remote ? cell(g.remote) : 'Local only (no remote)'
              const status = !g.isRepo ? '—'
                : [g.changed ? `${g.changed} uncommitted` : 'clean', g.ahead ? `${g.ahead} unpushed` : ''].filter(Boolean).join(', ')
              return `| \`${cell(short(f.path))}\` | ${repo} | ${g.isRepo ? `\`${cell(g.branch)}\`` : '—'} | ${status} | ${ago(f.modified, now) || '—'} |`
            }),
          ].join('\n')
          return (
            <Box key="sec-idle" flexDirection="column" gap={0.5}>
              <Button key="fold-idle" plain onPress={() =>
                update($, collapsed, ids => (ids.includes(id) ? ids.filter(x => x !== id) : [...ids, id]))}>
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
