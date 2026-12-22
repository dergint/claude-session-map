# session-map plugin

A Claude Code mod (hooks-module plugin) that draws a live pane in the desktop app's Code tab: every session in one table (group, environment, repository, folder, branch, PR, side chats, state), plus folders under `~/GitHub` with no sessions. Opened with `/session-map`.

It's distributed from this repo as a private marketplace (`dergint/claude-session-map`) and installed at user scope on the owner's Mac.

## Layout

- `.claude-plugin/plugin.json`: name, **version**, description, `types`.
- `.claude-plugin/marketplace.json`: makes this repo a marketplace; one entry, `source: "./"`.
- `hooks/hooks.json`: `{ "modules": ["./register.tsx"] }`.
- `hooks/register.tsx`: all the logic.
  - `refresh()` reads sessions with `$.mcp.call('ccd_session_mgmt', 'list_sessions' | 'get_session')`.
  - `gitInfo()` runs `git` per folder, and `scanRoot()` lists `~/GitHub`.
  - The `ui.render` hook draws the pane as Markdown tables.
- `types/index.d.ts`: the `$.state` contract. Every atom key used in `register.tsx` must be declared under `'session-map'` here.
- `tsconfig.json`: extends `.claude-plugin/types/tsconfig.json`, which the engine writes when it loads the mod (git-ignored).

## Rules when changing it

- Every `<Button>` (and a `<Markdown>` with `onLinkPress`) needs a unique `key`, or the whole pane fails to draw.
- Links in `<Markdown>` must be `https:`/`http:`/`file:`. Session links use the fake host `https://session.open/<id>`, caught in `onLinkPress`, which runs `open <claude:// link>`.
- If you change the shape of a stored atom value (`snapshot`, `columns`, …), bump its `shape` tag (e.g. `snapshot-3` → `snapshot-4`) so old stored values are dropped.
- The module has no DOM and no Node. Everything outside it goes through `$` (`$.process.run`, `$.mcp.call`, `$.clock`, …).
- To grep the API, use the types the engine writes at `.claude-plugin/types/claude-code/index.d.ts` (present once the mod has loaded), or ask Claude to load the `plugin-authoring` skill.

## Update workflow

1. Make the change in `hooks/register.tsx` (and `types/index.d.ts` if state changes).
2. Test it live, either way:
   - Load the `plugin-authoring` skill in the session and copy the mod into the session's dev-mods folder. It hot-reloads at the end of each turn.
   - Or run `claude --plugin-dir ~/GitHub/claude-session-map` in a terminal.
3. Check it:
   - `claude plugin validate .` must pass.
   - Type-check with `tsc` (the engine's `tsconfig.json`, or a scratch one including the API `.d.ts` with `lib: ["es2022"]`, `types: []`, `jsxFactory: "h"`).
4. Bump `"version"` in `.claude-plugin/plugin.json` (semver patch for fixes and small features).
5. Before pushing, run the secrets scan (the `plugin-authoring` skill's `scan_secrets` tool) and make sure no keys, internal URLs or other people's data are in the files.
6. Commit and push to `main`. Never force-push.
7. Update the installed copy:
   ```bash
   claude plugin marketplace update claude-session-map
   claude plugin update session-map@claude-session-map
   ```
   Then restart open sessions (the update applies on restart).

To roll back, `git revert` the bad commit, bump the version again, push, and run step 7.
