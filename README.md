# session-map

A live pane for the Claude desktop app's Code tab: every session in one table, with its group, environment, folder, git branch, PR, side chats and state. Rows can be grouped (folder, branch, group, environment, state) into collapsible sections, and columns can be reordered or hidden. Open it with `/session-map`.

## Install

At the prompt of a terminal session:

```
/plugin install session-map --marketplace dergint/claude-session-map
```

From a shell:

```
claude plugin install session-map --marketplace dergint/claude-session-map
```

In the desktop app, where `/plugin` does not run: click + next to the prompt box, then Plugins, Add marketplace with `dergint/claude-session-map`, then Add plugin.

This repository is private: installing needs read access on GitHub and a git credential for github.com on your machine (an SSH key, or `gh auth login` then `gh auth setup-git`).
