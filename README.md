# session-map

A live dashboard pane for the Claude desktop app's **Code** tab. It shows every Claude Code session in one table, so you can see at a glance which session works in which folder, repo, branch and environment, and which ones need you.

Open it in any session with:

```
/session-map
```

## What it shows

**Sessions table**: one row per session:

| Column | Meaning |
|---|---|
| Session | Title; click to open that session |
| State | 🟠 Needs you · 🔴 Failed · 🟢 Working · 🔵 Unread · ⚪ Idle |
| Group | The sidebar group the session is filed under |
| Environment | Local, Local · no folder, Cloud or SSH |
| Repository | The folder's GitHub repo (links to GitHub) |
| Folder | The session's working folder |
| Branch | The folder's current git branch, with uncommitted / unpushed counts |
| PR | The session's pull request and its status (links to GitHub) |
| Side chats | How many `/btw` side chats hang off the session |
| Last active | When the session last did anything |

**Controls**
- **Show:** All · Needs you · Active. **Show side chats** lists each side chat as a ↳ row under its session.
- **Group by:** None · Folder · Repository · Branch · Group · Environment · State. Each section's heading folds it, and **Expand all / Collapse all** act on every section.
- **Columns…:** reorder (↑/↓), hide and re-add columns, or reset them.
- **Refresh**. It also refreshes by itself every 20 seconds.

**Folders with no sessions**: a collapsible section listing folders under `~/GitHub` (top level, plus git repos nested up to 4 deep) that no session works in, with repo, branch, git status and last change.

Your layout (grouping, folded sections, columns, filters) is remembered.

## How it decides what's linked

A session is tied to a folder only through its **working folder**, the folder it was opened in (or moved to). Folders a session merely edited by path, or repos it pushed to, don't count. Repository and branch are read live from that folder with `git`.

## Install

From a shell:

```
claude plugin install session-map --marketplace dergint/claude-session-map
```

At the prompt of a terminal session:

```
/plugin install session-map --marketplace dergint/claude-session-map
```

In the desktop app, where `/plugin` does not run: click **+** next to the prompt box, then **Plugins**, **Add marketplace** with `dergint/claude-session-map`, then **Add plugin**.

This repository is private: installing needs read access on GitHub and a git credential for github.com on your machine (an SSH key, or `gh auth login` then `gh auth setup-git`).

## Update

After a new version is pushed:

```
claude plugin marketplace update claude-session-map
claude plugin update session-map@claude-session-map
```

Then restart open sessions; new sessions pick it up automatically.

## Limits

- Lists sessions the desktop app knows about (up to 100, archived ones left out). Some terminal-only or cloud sessions may be missing.
- Git details are only read for local folders, not cloud or SSH sessions.
- Columns can't be dragged in the table itself; use **Columns…** to reorder.
- Installed plugins run on your Mac only, not inside cloud session sandboxes.

## Developing

See [CLAUDE.md](CLAUDE.md) for the code layout, the rules the pane's code must follow, and the step-by-step change → test → version → push → update workflow.
