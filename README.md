# Scope

Telescope-style live grep for VS Code. It runs in VS Code's own picker (like the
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
| Scope: Live Grep (`vscope.liveGrep`) | Cmd+Shift+F (Ctrl+Shift+F on Windows / Linux) |
| Scope: Grep Word Under Cursor (`vscope.grepWord`) | — |
| Scope: Resume Last Search (`vscope.resume`) | — |

Live Grep starts with the editor's selection as the query, when there is one. Grep Word Under Cursor also
uses the selection first, and the word under the cursor when nothing is selected.

VSCodeVim leader bindings (in User settings):

```json
"vim.leader": "<space>",
"vim.normalModeKeyBindingsNonRecursive": [
  { "before": ["<leader>", "f", "g"], "commands": ["vscope.liveGrep"] },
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

## Live Grep options

| Key | Action |
| --- | --- |
| Alt+R / Alt+C / Alt+W, on Mac Ctrl+R / Ctrl+C / Ctrl+W (or r / c / w in normal mode) | toggle regex / match case / whole word |
| Alt+I, on Mac Ctrl+I | files to include |
| Alt+E, on Mac Ctrl+E | files to exclude |

Include and exclude work like VS Code's search: comma-separated folders, files or globs. A plain path
such as `src` or `migrations` means that folder (or file) anywhere in the tree, a leading `./` (`./src`)
only matches at the root of a workspace folder, and globs (`*.ts`, `src/**/*.py`, `*.{ts,tsx}`) pass through. An
exclude wins over an include, so include `src` and exclude `src/legacy` works. They're saved per
workspace and shown under the search box while set; clear one by saving it empty.

The include / exclude key opens that filter's box. Enter or the same key saves and goes back to the
search, the other key saves and switches to the other filter, and Esc goes back without saving. The
two filter buttons beside the search box do the same as the keys.

For a one-off filter, add it to the query after ` -- ` (`!` excludes): `def save -- ./app !tests`. A one-off
include replaces the saved include for that search; the saved exclude still applies.

## Settings

- `vscope.maxResults` (default 1000): live grep stops collecting after this many matches.
- `vscope.scrollOff` (default 8): rows kept visible past the selection while moving, like Vim's
  `scrolloff`. About half the list's visible rows keeps the selection in the middle.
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
- `src/search.ts`: ripgrep live grep, streamed and cancelled on each keystroke.
