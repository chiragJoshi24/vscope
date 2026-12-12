import * as path from "path";
import * as vscode from "vscode";
import { fileGlobs, grep, GrepOptions, GrepResult, parseQuery, Ripgrep } from "./search";

const CONTEXT_ACTIVE = "vscope.active";
const CONTEXT_NORMAL_MODE = "vscope.normalMode";
const CONTEXT_EDITING_FILTER = "vscope.editingFilter";

interface ResultItem extends vscode.QuickPickItem {
  result: GrepResult;
}

type Toggle = "regex" | "matchCase" | "wholeWord";
type Toggles = Omit<GrepOptions, "globs">;
const TOGGLE_BUTTONS: Record<Toggle, { icon: string; label: string; shortcutKey: string }> = {
  regex: { icon: "regex", label: "Use Regular Expression", shortcutKey: "R" },
  matchCase: { icon: "case-sensitive", label: "Match Case", shortcutKey: "C" },
  wholeWord: { icon: "whole-word", label: "Match Whole Word", shortcutKey: "W" },
};
// On a Mac, Option+letter can be a dead key (on ABC-India every one is), which composes an accent instead
// of reaching the keybinding, so the Mac bindings in package.json use Ctrl. Elsewhere Ctrl+C / Ctrl+W are
// copy and close, so those keep Alt.
const SHORTCUT_MODIFIER = process.platform === "darwin" ? "⌃" : "Alt+";

type FilterField = "include" | "exclude";

let currentPicker: Picker | undefined;
let lastSearch: { query: string; selectedIndex: number } | undefined;
let log: vscode.OutputChannel;
let ripgrepPath: string;
let lineHighlight: vscode.TextEditorDecorationType;
let matchHighlight: vscode.TextEditorDecorationType;
let globalState: vscode.Memento;
let toggles: Toggles;
// Include/exclude paths only make sense for one project, so they're kept per workspace.
let workspaceState: vscode.Memento;
let fileFilters: Record<FilterField, string>;

export function activate(context: vscode.ExtensionContext) {
  log = vscode.window.createOutputChannel("Scope");
  ripgrepPath = path.join(
    vscode.env.appRoot,
    "node_modules.asar.unpacked",
    "@vscode",
    "ripgrep-universal",
    "bin",
    `${process.platform}-${process.arch}`,
    process.platform === "win32" ? "rg.exe" : "rg",
  );
  globalState = context.globalState;
  toggles = globalState.get("vscope.toggles", { regex: false, matchCase: false, wholeWord: false });
  workspaceState = context.workspaceState;
  fileFilters = workspaceState.get("vscope.fileFilters", { include: "", exclude: "" });
  lineHighlight = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor("vscope.lineBackground"),
    borderColor: new vscode.ThemeColor("vscope.lineBorder"),
    borderStyle: "solid",
    borderWidth: "0 0 0 4px",
    overviewRulerColor: new vscode.ThemeColor("vscope.lineBorder"),
    overviewRulerLane: vscode.OverviewRulerLane.Full,
  });
  matchHighlight = vscode.window.createTextEditorDecorationType({
    backgroundColor: new vscode.ThemeColor("vscope.matchBackground"),
    borderColor: new vscode.ThemeColor("vscope.matchBorder"),
    borderStyle: "solid",
    borderWidth: "1px",
    borderRadius: "3px",
    fontWeight: "bold",
  });
  context.subscriptions.push(log, lineHighlight, matchHighlight);

  const openPicker = (query = "", selectedIndex = 0, normalMode?: boolean) => {
    const replaced = currentPicker;
    replaced?.close();
    currentPicker = new Picker(query, selectedIndex, normalMode, replaced);
  };
  const withPicker = (action: (picker: Picker) => void) => () => currentPicker && action(currentPicker);

  context.subscriptions.push(
    vscode.commands.registerCommand("vscope.liveGrep", () => openPicker(selectionText())),
    vscode.commands.registerCommand("vscope.grepWord", () => openPicker(selectionText() || wordUnderCursor())),
    vscode.commands.registerCommand("vscope.resume", () => {
      if (lastSearch) openPicker(lastSearch.query, lastSearch.selectedIndex, true);
      else openPicker();
    }),
    vscode.commands.registerCommand("vscope.next", withPicker((picker) => picker.move(1))),
    vscode.commands.registerCommand("vscope.prev", withPicker((picker) => picker.move(-1))),
    vscode.commands.registerCommand("vscope.pageDown", withPicker((picker) => picker.move(10))),
    vscode.commands.registerCommand("vscope.pageUp", withPicker((picker) => picker.move(-10))),
    vscode.commands.registerCommand("vscope.last", withPicker((picker) => picker.moveTo(Number.MAX_SAFE_INTEGER))),
    vscode.commands.registerCommand("vscope.normalMode", withPicker((picker) => picker.setNormalMode(true))),
    vscode.commands.registerCommand("vscope.open", withPicker((picker) => picker.accept(false))),
    vscode.commands.registerCommand("vscope.toggleRegex", withPicker((picker) => picker.toggle("regex"))),
    vscode.commands.registerCommand("vscope.toggleMatchCase", withPicker((picker) => picker.toggle("matchCase"))),
    vscode.commands.registerCommand("vscope.toggleWholeWord", withPicker((picker) => picker.toggle("wholeWord"))),
    vscode.commands.registerCommand("vscope.editInclude", withPicker((picker) => picker.editFilter("include"))),
    vscode.commands.registerCommand("vscope.editExclude", withPicker((picker) => picker.editFilter("exclude"))),
    vscode.commands.registerCommand("vscope.closeFilter", withPicker((picker) => picker.closeFilter())),
    vscode.commands.registerCommand("vscope.cancel", withPicker((picker) => picker.cancel())),
  );
}

export function deactivate() {
  currentPicker?.close();
}

function selectionText(): string {
  const editor = vscode.window.activeTextEditor;
  if (!editor || editor.selection.isEmpty) return "";
  const text = editor.document.getText(editor.selection);
  return text.includes("\n") ? "" : text;
}

function wordUnderCursor(): string {
  const editor = vscode.window.activeTextEditor;
  if (!editor) return "";
  const range = editor.document.getWordRangeAtPosition(editor.selection.active);
  return range ? editor.document.getText(range) : "";
}

class Picker {
  private quickPick: vscode.QuickPick<ResultItem>;
  private ripgrep: Ripgrep | undefined;
  private maxResults: number;
  private scrollOff: number;
  private items: ResultItem[] = [];
  private normalMode = false;
  /** In normal mode the query is frozen; typed characters are read as commands, then removed. */
  private frozenQuery = "";
  private awaitingSecondG = false;
  private cancelGrep?: () => void;
  private searchTimer?: NodeJS.Timeout;
  private previewTimer?: NodeJS.Timeout;
  private scrollTimer?: NodeJS.Timeout;
  /** Where a move is headed while the list is briefly parked on the look-ahead item (see moveTo). */
  private moveTarget = -1;
  private accepted = false;
  private cancelled = false;
  private closed = false;
  /** The last search's ripgrep error, shown in the title until the next search. */
  private searchError?: string;
  private filterBox?: vscode.InputBox;
  private filterField: FilterField = "include";
  // A picker that replaces another (Live Grep pressed inside it) takes over where the first one started and
  // the previews it opened, so a cancel still goes back to the editor you started from.
  private origin?: { uri: vscode.Uri; selection: vscode.Selection; column?: vscode.ViewColumn };
  /** Tabs open before the picker, as "viewColumn uri", so a preview in another group isn't mistaken for one. */
  private tabsOpenBefore: Set<string>;
  private previewedUris: Set<string>;

  constructor(
    query: string,
    selectedIndex: number,
    startInNormalMode: boolean | undefined,
    replaced: Picker | undefined,
  ) {
    const config = vscode.workspace.getConfiguration("vscope");
    this.maxResults = config.get("maxResults", 1000);
    this.scrollOff = config.get("scrollOff", 8);
    let roots = (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);
    if (roots.length === 0) {
      const document = vscode.window.activeTextEditor?.document;
      if (document?.uri.scheme === "file") roots = [path.dirname(document.uri.fsPath)];
    }
    if (roots.length) {
      this.ripgrep = { path: ripgrepPath, roots, extraArgs: config.get<string[]>("extraRipgrepArgs", []) };
    }

    const editor = vscode.window.activeTextEditor;
    this.origin = replaced
      ? replaced.origin
      : editor && { uri: editor.document.uri, selection: editor.selection, column: editor.viewColumn };
    this.tabsOpenBefore = replaced?.tabsOpenBefore ?? new Set(openTabKeys());
    this.previewedUris = replaced?.previewedUris ?? new Set();

    const quickPick = vscode.window.createQuickPick<ResultItem>();
    this.quickPick = quickPick;
    quickPick.matchOnDescription = false;
    quickPick.matchOnDetail = false;
    (quickPick as any).sortByLabel = false; // keep ripgrep's order
    quickPick.value = query;

    quickPick.onDidChangeValue((value) => this.handleInput(value));
    quickPick.onDidChangeActive((activeItems) => this.schedulePreview(activeItems[0]));
    quickPick.onDidAccept(() => (this.normalMode ? this.accept(false) : this.setNormalMode(true)));
    quickPick.onDidHide(() => this.tearDown());
    quickPick.onDidTriggerButton((button) => {
      const { toggleName, filterField } = button as { toggleName?: Toggle; filterField?: FilterField };
      if (toggleName) this.toggle(toggleName);
      else if (filterField) this.editFilter(filterField);
    });

    this.updateControls();
    this.setNormalMode(startInNormalMode ?? config.get("startInNormalMode", false));
    vscode.commands.executeCommand("setContext", CONTEXT_ACTIVE, true);
    quickPick.show();
    this.search(query, false, selectedIndex);
  }

  cancel() {
    this.cancelled = true;
    this.close();
  }

  close() {
    // While the include/exclude box is up the picker is already hidden, so hide() wouldn't fire onDidHide.
    const box = this.filterBox;
    if (box) {
      this.filterBox = undefined;
      vscode.commands.executeCommand("setContext", CONTEXT_EDITING_FILTER, false);
      box.dispose();
      this.tearDown();
    } else this.quickPick.hide();
  }

  setNormalMode(on: boolean) {
    this.normalMode = on;
    this.awaitingSecondG = false;
    this.frozenQuery = this.quickPick.value;
    vscode.commands.executeCommand("setContext", CONTEXT_NORMAL_MODE, on);
    this.updateTitle();
  }

  toggle(toggle: Toggle) {
    toggles = { ...toggles, [toggle]: !toggles[toggle] };
    globalState.update("vscope.toggles", toggles);
    this.updateControls();
    this.search(this.currentQuery(), true);
  }

  editFilter(field: FilterField) {
    const openBox = this.filterBox;
    if (openBox) {
      this.saveFilter(openBox.value);
      if (field === this.filterField) this.closeFilter();
      else this.loadFilterField(openBox, field);
      return;
    }
    // Only one quick input can be up at a time, so the box hides the picker. `filterBox` keeps tearDown from
    // running for that hide, and dropping vscope.active stops the picker's keys (Esc → normal mode,
    // Ctrl+J, the regex / case / word toggles...) from firing inside the box.
    const box = vscode.window.createInputBox();
    this.filterBox = box;
    box.placeholder = "Folders, files or globs, comma-separated: src, ./docs, *.ts";
    this.loadFilterField(box, field);
    box.onDidAccept(() => {
      this.saveFilter(box.value);
      this.closeFilter();
    });
    // Esc is bound to vscope.closeFilter, so a hide that gets here means another quick input opened (Cmd+P)
    // or focus moved away. Close the picker, as its own onDidHide does in those cases: showing it again would
    // close the quick input that just opened. Also fires when closeFilter shows the picker over the box,
    // and when close() disposes the box, both after filterBox is cleared.
    box.onDidHide(() => this.filterBox === box && this.close());
    vscode.commands.executeCommand("setContext", CONTEXT_ACTIVE, false);
    vscode.commands.executeCommand("setContext", CONTEXT_EDITING_FILTER, true);
    box.show();
  }

  private loadFilterField(box: vscode.InputBox, field: FilterField) {
    this.filterField = field;
    box.title = field === "include" ? "Files to Include" : "Files to Exclude";
    box.value = fileFilters[field];
  }

  private saveFilter(value: string) {
    const trimmed = value.trim();
    if (trimmed === fileFilters[this.filterField]) return;
    fileFilters = { ...fileFilters, [this.filterField]: trimmed };
    workspaceState.update("vscope.fileFilters", fileFilters);
    this.updateControls();
    this.search(this.currentQuery(), true);
  }

  closeFilter() {
    const box = this.filterBox;
    // A key can reach the window before the setContext that clears vscope.editingFilter does (Enter, then Esc
    // within one round trip to the extension host), so this can run after the box is already gone.
    if (!box) return;
    this.filterBox = undefined;
    vscode.commands.executeCommand("setContext", CONTEXT_EDITING_FILTER, false);
    vscode.commands.executeCommand("setContext", CONTEXT_ACTIVE, true);
    this.quickPick.show();
    box.dispose();
  }

  private updateTitle() {
    // The quick pick API has no way to style the input's cursor, so the title is the only place to show the mode.
    const title = !this.ripgrep
      ? "Scope: open a folder or a file to search"
      : this.searchError
        ? `Scope: ${this.searchError}`
        : this.normalMode
          ? "Live Grep · Normal"
          : "Live Grep";
    // Every assignment is sent to the window, and search() calls this on each keystroke.
    if (this.quickPick.title !== title) this.quickPick.title = title;
  }

  private updateControls() {
    if (!this.ripgrep) return;
    const { include, exclude } = fileFilters;
    this.quickPick.placeholder = "Search text in files";
    this.quickPick.prompt =
      [include && `in: ${include}`, exclude && `not in: ${exclude}`].filter(Boolean).join("   ·   ") || undefined;
    this.quickPick.buttons = [
      ...(Object.keys(TOGGLE_BUTTONS) as Toggle[]).map((toggle) => ({
        iconPath: new vscode.ThemeIcon(TOGGLE_BUTTONS[toggle].icon),
        tooltip: `${TOGGLE_BUTTONS[toggle].label} (${SHORTCUT_MODIFIER}${TOGGLE_BUTTONS[toggle].shortcutKey})`,
        toggle: { checked: toggles[toggle] },
        location: vscode.QuickInputButtonLocation.Input,
        toggleName: toggle,
      })),
      {
        iconPath: new vscode.ThemeIcon("filter"),
        tooltip: `Files to Include (${SHORTCUT_MODIFIER}I)${include ? `: ${include}` : ""}`,
        location: vscode.QuickInputButtonLocation.Inline,
        filterField: "include",
      },
      {
        iconPath: new vscode.ThemeIcon("exclude"),
        tooltip: `Files to Exclude (${SHORTCUT_MODIFIER}E)${exclude ? `: ${exclude}` : ""}`,
        location: vscode.QuickInputButtonLocation.Inline,
        filterField: "exclude",
      },
    ] as vscode.QuickInputButton[];
  }

  private handleInput(value: string) {
    if (!this.normalMode) {
      this.search(value);
      return;
    }
    // Normal mode: whatever was typed is a command. Work out which key, then restore the query. The restore
    // comes back from the window as another change, which matches frozenQuery and is ignored here.
    if (value === this.frozenQuery) return;
    const typed = insertedChar(this.frozenQuery, value);
    this.quickPick.value = this.frozenQuery;
    if (typed) this.runNormalModeKey(typed);
  }

  private runNormalModeKey(key: string) {
    // j, k, G, Ctrl+D and Ctrl+U are keybindings (package.json), not read here: a keybinding takes the key
    // before it reaches the input, so moving doesn't type a character and then remove it. Backspace and the
    // delete keys are bound to VS Code's built-in "noop" for the same reason: otherwise the input loses a
    // character until the restore above comes back, which flickers.
    if (key !== "g") this.awaitingSecondG = false;
    switch (key) {
      case "g":
        // moveTo clears awaitingSecondG.
        if (this.awaitingSecondG) this.moveTo(0);
        else this.awaitingSecondG = true;
        return;
      case "l":
        return this.accept(false);
      case "s":
      case "v":
        return this.accept(true);
      case "i":
      case "a":
      case "/":
        return this.setNormalMode(false);
      case "S":
        this.quickPick.value = "";
        this.setNormalMode(false);
        return this.search("");
      case "r":
        return this.toggle("regex");
      case "c":
        return this.toggle("matchCase");
      case "w":
        return this.toggle("wholeWord");
      case "q":
        return this.cancel();
    }
  }

  private activeIndex(): number {
    const active = this.quickPick.activeItems[0];
    return active ? this.items.indexOf(active) : -1;
  }

  move(delta: number) {
    const count = this.items.length;
    if (!count) return;
    const from = Math.max(0, this.moveTarget >= 0 ? this.moveTarget : this.activeIndex());
    // Single steps wrap around (k on the first result goes to the last, j on the last to the first).
    if (Math.abs(delta) === 1) this.moveTo((from + delta + count) % count);
    else this.moveTo(from + delta);
  }

  moveTo(index: number) {
    this.awaitingSecondG = false;
    if (!this.items.length) return;
    const clamped = Math.max(0, Math.min(this.items.length - 1, index));
    // Like Vim's scrolloff: keep `scrollOff` rows visible past the selection so it sits mid-list instead of
    // at the edge. The API can't scroll the list, and VS Code only scrolls just enough to show the active
    // item, so first make the item `scrollOff` rows further on active (scrolling it into view), then the
    // real one, which is then already visible and stays put. The extension host merges every quick-pick
    // change made in the same tick into one message, so the second assignment has to wait a tick or the
    // first would never reach the list. The preview is debounced, so the look-ahead item isn't previewed.
    const from = this.moveTarget >= 0 ? this.moveTarget : this.activeIndex();
    const lookAhead =
      clamped >= from
        ? Math.min(clamped + this.scrollOff, this.items.length - 1)
        : Math.max(clamped - this.scrollOff, 0);
    clearTimeout(this.scrollTimer);
    this.moveTarget = -1;
    if (lookAhead === clamped) {
      this.quickPick.activeItems = [this.items[clamped]];
      return;
    }
    this.moveTarget = clamped;
    this.quickPick.activeItems = [this.items[lookAhead]];
    this.scrollTimer = setTimeout(() => {
      this.moveTarget = -1;
      this.quickPick.activeItems = [this.items[clamped]];
    }, 0);
  }

  /** `selectedIndex`: the result to select once enough results have arrived, when resuming a search. */
  private search(query: string, immediate = false, selectedIndex = 0) {
    if (!this.ripgrep) return;
    const ripgrep = this.ripgrep;
    this.cancelGrep?.();
    this.cancelGrep = undefined;
    clearTimeout(this.searchTimer);

    this.searchError = undefined;
    this.updateTitle();
    const { pattern, globs } = parseQuery(query);
    if (!pattern) {
      this.setItems([], false);
      this.quickPick.busy = false;
      return;
    }
    this.quickPick.busy = true;
    this.searchTimer = setTimeout(() => {
      let firstBatch = true;
      // Excludes go last: when rg globs conflict the later one wins, so "src" in, "src/legacy" out works.
      // rg searches a file that matches any include glob, so a saved include next to a one-off one from the
      // query would widen the search (include src, `foo -- *.py` would add every .py file). The one-off
      // include replaces the saved one instead.
      const queryHasInclude = globs.some((glob) => !glob.startsWith("!"));
      const options = {
        ...toggles,
        globs: [
          ...(queryHasInclude ? [] : fileGlobs(fileFilters.include, false)),
          ...globs,
          ...fileGlobs(fileFilters.exclude, true),
        ],
      };
      this.cancelGrep = grep(ripgrep, pattern, this.maxResults, options, {
        onBatch: (batch) => {
          const items = batch.map((result) => {
            const text = result.text.replace(/\t/g, "  ").trim();
            return {
              label: text.length > 200 ? text.slice(0, 200) + "…" : text || " ",
              description: `${result.relativePath}:${result.line}`,
              alwaysShow: true,
              result,
            };
          });
          this.setItems(items, !firstBatch);
          firstBatch = false;
          if (selectedIndex > 0 && this.items.length > selectedIndex) {
            this.moveTo(selectedIndex);
            selectedIndex = 0;
          }
        },
        onDone: (error) => {
          if (firstBatch) this.setItems([], false);
          this.quickPick.busy = false;
          if (error) {
            log.appendLine(`grep error for ${JSON.stringify(query)}: ${error}`);
            this.searchError = error;
            this.updateTitle();
          }
        },
      });
    }, immediate ? 0 : 25);
  }

  private setItems(items: ResultItem[], append: boolean) {
    const active = append ? this.quickPick.activeItems[0] : undefined;
    this.items = append ? this.items.concat(items) : items;
    this.quickPick.items = this.items;
    if (active) this.quickPick.activeItems = [active];
  }

  private schedulePreview(item: ResultItem | undefined) {
    clearTimeout(this.previewTimer);
    if (!item) return;
    this.previewTimer = setTimeout(() => this.preview(item.result), 40);
  }

  private async preview(result: GrepResult) {
    try {
      const uri = vscode.Uri.file(result.absolutePath);
      this.previewedUris.add(uri.toString());
      // No `selection` here: it would move the cursor of an editor that was already open, and a cancel only
      // puts back the cursor of the editor you started from.
      const editor = await vscode.window.showTextDocument(uri, {
        preview: true,
        preserveFocus: true,
        viewColumn: this.origin?.column,
      });
      if (this.closed) return;
      const position = matchPosition(editor.document, result);
      const range = new vscode.Range(position, position);
      editor.revealRange(range, vscode.TextEditorRevealType.InCenterIfOutsideViewport);
      editor.setDecorations(lineHighlight, [range]);
      editor.setDecorations(
        matchHighlight,
        matchRanges(editor.document, position.line, parseQuery(this.currentQuery()).pattern, toggles),
      );
    } catch (error: any) {
      log.appendLine(`preview of ${result.relativePath} failed: ${error?.message ?? error}`);
    }
  }

  async accept(split: boolean) {
    const active = this.quickPick.activeItems[0];
    if (!active) return;
    this.accepted = true;
    this.saveLastSearch();
    this.quickPick.hide();
    const { result } = active;
    try {
      // Beside the editor you started from, not beside the preview that replaced it in its group.
      if (split) await this.restoreEditors();
      const document = await vscode.workspace.openTextDocument(vscode.Uri.file(result.absolutePath));
      const position = matchPosition(document, result);
      const range = new vscode.Range(position, position);
      const editor = await vscode.window.showTextDocument(document, {
        preview: false,
        viewColumn: split ? vscode.ViewColumn.Beside : this.origin?.column,
        selection: range,
      });
      editor.revealRange(range, vscode.TextEditorRevealType.InCenter);
    } catch (error: any) {
      vscode.window.showErrorMessage(`Scope: could not open ${result.relativePath}: ${error?.message ?? error}`);
    }
  }

  private currentQuery(): string {
    return this.normalMode ? this.frozenQuery : this.quickPick.value;
  }

  private saveLastSearch() {
    lastSearch = { query: this.currentQuery(), selectedIndex: Math.max(0, this.activeIndex()) };
  }

  private async tearDown() {
    if (this.closed || this.filterBox) return;
    this.closed = true;
    if (!this.accepted) this.saveLastSearch();
    this.cancelGrep?.();
    clearTimeout(this.searchTimer);
    clearTimeout(this.previewTimer);
    clearTimeout(this.scrollTimer);
    // The hide arrives from the window after openPicker has already shown the picker that replaces this one,
    // so the context keys belong to that one by now.
    if (currentPicker === this) {
      currentPicker = undefined;
      vscode.commands.executeCommand("setContext", CONTEXT_ACTIVE, false);
      vscode.commands.executeCommand("setContext", CONTEXT_NORMAL_MODE, false);
    }
    for (const editor of vscode.window.visibleTextEditors) {
      editor.setDecorations(lineHighlight, []);
      editor.setDecorations(matchHighlight, []);
    }
    this.quickPick.dispose();
    // VS Code only says the picker was hidden, not why. It's also hidden when another quick input opens over
    // it (Cmd+P, Cmd+Shift+P), when focus moves elsewhere, and when a new Scope picker replaces it. In those
    // cases the editors are left alone: restoring would pull focus and close the quick input that just opened.
    if (this.accepted || !this.cancelled) return;
    await this.restoreEditors();
  }

  /** Closes the preview tabs this search opened and goes back to the editor you started from. */
  private async restoreEditors() {
    const strayTabs = [];
    for (const group of vscode.window.tabGroups.all)
      for (const tab of group.tabs) {
        const uri = (tab.input as any)?.uri as vscode.Uri | undefined;
        if (
          uri &&
          tab.isPreview &&
          this.previewedUris.has(uri.toString()) &&
          !this.tabsOpenBefore.has(`${group.viewColumn} ${uri}`)
        )
          strayTabs.push(tab);
      }
    if (strayTabs.length) await vscode.window.tabGroups.close(strayTabs, true);
    if (this.origin) {
      await vscode.window.showTextDocument(this.origin.uri, {
        viewColumn: this.origin.column,
        selection: this.origin.selection,
      });
    }
  }
}

/**
 * rg reports byte columns, editor positions count UTF-16 units, so non-ASCII text before the match (Hindi
 * strings, emoji) would put the cursor past it. The line is read from the document because rg's copy of a
 * long line is cut off at --max-columns, before matches further along it.
 */
function matchPosition(document: vscode.TextDocument, result: GrepResult): vscode.Position {
  const line = result.line - 1;
  // The file can have changed since the search.
  const text = line < document.lineCount ? document.lineAt(line).text : "";
  return new vscode.Position(line, Buffer.from(text).subarray(0, result.byteColumn - 1).toString().length);
}

/** Every match of `pattern` on `line`, using the same regex / case / whole-word settings as the search. */
function matchRanges(document: vscode.TextDocument, line: number, pattern: string, options: Toggles): vscode.Range[] {
  if (!pattern || line >= document.lineCount) return [];
  const text = document.lineAt(line).text;
  let source = options.regex ? pattern : pattern.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  // Unicode-aware like rg's --word-regexp; JS's \b only knows ASCII word characters.
  if (options.wholeWord) source = `(?<![\\p{L}\\p{N}_])(?:${source})(?![\\p{L}\\p{N}_])`;
  let regex: RegExp;
  try {
    regex = new RegExp(source, options.matchCase ? "gu" : "giu");
  } catch {
    return []; // ripgrep regex syntax JS doesn't understand
  }
  const ranges: vscode.Range[] = [];
  for (const match of text.matchAll(regex)) {
    if (match[0].length === 0) continue;
    ranges.push(new vscode.Range(line, match.index, line, match.index + match[0].length));
  }
  return ranges;
}

function openTabKeys(): string[] {
  const keys: string[] = [];
  for (const group of vscode.window.tabGroups.all)
    for (const tab of group.tabs) {
      const uri = (tab.input as any)?.uri as vscode.Uri | undefined;
      if (uri) keys.push(`${group.viewColumn} ${uri}`);
    }
  return keys;
}

/** The single character that turns `before` into `after`, if that's what happened. */
function insertedChar(before: string, after: string): string | undefined {
  if (after.length !== before.length + 1) return undefined;
  let index = 0;
  while (index < before.length && before[index] === after[index]) index++;
  return after.slice(0, index) + after.slice(index + 1) === before ? after[index] : undefined;
}
