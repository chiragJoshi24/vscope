# Scope

Telescope-style live grep and file finder for VS Code. It runs in VS Code's own picker (like the
Command Palette) and adds Vim-style insert and normal modes. The highlighted result previews in the
editor behind the picker as you move.

Searching is done by the ripgrep binary that ships with VS Code, so there is nothing else to install.

## Install

```bash
code --install-extension vscope.vsix
```

## Commands

| Command | Default key |
| --- | --- |
| Scope: Live Grep (`vscope.liveGrep`) | Cmd+Shift+F |
| Scope: Find Files (`vscope.findFiles`) | — |
| Scope: Grep Word Under Cursor (`vscope.grepWord`) | — |
| Scope: Resume Last Search (`vscope.resume`) | — |

Live Grep starts with the editor's selection as the query, when there is one.

VSCodeVim leader bindings (in User settings):

```json
"vim.leader": "<space>",
"vim.normalModeKeyBindingsNonRecursive": [
  { "before": ["<leader>", "f", "g"], "commands": ["vscope.liveGrep"] },
  { "before": ["<leader>", "f", "f"], "commands": ["vscope.findFiles"] },
  { "before": ["<leader>", "f", "w"], "commands": ["vscope.grepWord"] },
  { "before": ["<leader>", "f", "r"], "commands": ["vscope.resume"] }
]
```

## Keys

**Insert mode** (typing filters results)

| Key | Action |
| --- | --- |
| Enter / Esc | switch to normal mode |
| Ctrl+j / Ctrl+k (also Ctrl+n / Ctrl+p, arrows) | move down / up |
| Ctrl+Enter | open the selected result |

**Normal mode** (the query is frozen; keys are commands)

| Key | Action |
| --- | --- |
| j / k | move down / up |
| gg / G | first / last result |
| Ctrl+d / Ctrl+u | move 10 down / up |
| Enter or l | open |
| s or v | open in a split to the side |
| i / a / `/` | back to insert mode |
| S | clear the query and go to insert mode |
| q / Esc | close (returns to where you were) |

## Settings

- `vscope.maxResults` (default 1000): live grep stops collecting after this many matches.
- `vscope.startInNormalMode` (default false).
- `vscope.extraRipgrepArgs`: e.g. `["--hidden", "--glob=!.git"]`.

## Develop

```bash
npm install
npm run watch      # rebuild on change; press F5 in VS Code to launch an Extension Development Host
npm run package    # builds vscope.vsix
```

Layout:

- `src/extension.ts`: commands, the picker and its modes, editor preview, opening files.
- `src/search.ts`: ripgrep live grep (streamed, cancelled on each keystroke), file index, preview reader.
- `src/fuzzy.ts`: fzf-style fuzzy matcher for file names.
