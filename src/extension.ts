import * as path from "path";
import * as vscode from "vscode";
import { fileGlobs, findRipgrep, grep, GrepOptions, GrepResult, parseQuery, SearchContext } from "./search";

const CTX_ACTIVE = "vscope.active";
const CTX_NORMAL = "vscope.normalMode";
const CTX_FILTER = "vscope.editingFilter";

interface ResultItem extends vscode.QuickPickItem {
  result: GrepResult;
}

interface LastSearch {
  query: string;
  index: number;
}

let current: Picker | undefined;
let last: LastSearch | undefined;
let log: vscode.OutputChannel;
let lineHighlight: vscode.TextEditorDecorationType;

type Toggle = "regex" | "matchCase" | "wholeWord";
type Toggles = Omit<GrepOptions, "globs">;
let toggles: Toggles = { regex: false, matchCase: false, wholeWord: false };
let globalState: vscode.Memento;
const TOGGLE_INFO: Record<Toggle, { icon: string; label: string; key: string }> = {
  regex: { icon: "regex", label: "Use Regular Expression", key: "R" },
  matchCase: { icon: "case-sensitive", label: "Match Case", key: "C" },
  wholeWord: { icon: "whole-word", label: "Match Whole Word", key: "W" },
};
let matchHighlight: vscode.TextEditorDecorationType;
// On a Mac, Option+letter can be a dead key (on ABC-India every one is), which composes an accent instead
// of reaching the keybinding, so the Mac bindings in package.json use Ctrl. Elsewhere Ctrl+C / Ctrl+W are
// copy and close, so those keep Alt.
const SHORTCUT_MODIFIER = process.platform === "darwin" ? "⌃" : "Alt+";

type FilterField = "include" | "exclude";
let fileFilters: Record<FilterField, string> = { include: "", exclude: "" };
// Include/exclude paths only make sense for one project, so they're kept per workspace.
let workspaceState: vscode.Memento;

export function activate(context: vscode.ExtensionContext) {
  log = vscode.window.createOutputChannel("Scope");
  globalState = context.globalState;
  toggles = { ...toggles, ...globalState.get<Partial<Toggles>>("vscope.toggles", {}) };
  workspaceState = context.workspaceState;
  fileFilters = { ...fileFilters, ...workspaceState.get<Partial<typeof fileFilters>>("vscope.fileFilters", {}) };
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
  log.appendLine(`ripgrep: ${findRipgrep(vscode.env.appRoot)}`);

  const open = (query = "", index = 0, normal?: boolean) => {
    current?.close();
    current = new Picker(query, index, normal);
  };
  const withPicker = (fn: (p: Picker) => void) => () => current && fn(current);

  context.subscriptions.push(
    vscode.commands.registerCommand("vscope.liveGrep", () => open(selectionText())),
    vscode.commands.registerCommand("vscope.grepWord", () => open(selectionText() || wordUnderCursor())),
    vscode.commands.registerCommand("vscope.resume", () => {
      if (last) open(last.query, last.index, true);
      else open();
    }),
    vscode.commands.registerCommand("vscope.next", withPicker((p) => p.move(1))),
    vscode.commands.registerCommand("vscope.prev", withPicker((p) => p.move(-1))),
    vscode.commands.registerCommand("vscope.pageDown", withPicker((p) => p.move(10))),
    vscode.commands.registerCommand("vscope.pageUp", withPicker((p) => p.move(-10))),
    vscode.commands.registerCommand("vscope.last", withPicker((p) => p.moveTo(Number.MAX_SAFE_INTEGER))),
    vscode.commands.registerCommand("vscope.normalMode", withPicker((p) => p.setNormal(true))),
    vscode.commands.registerCommand("vscope.open", withPicker((p) => p.accept(false))),
    vscode.commands.registerCommand("vscope.toggleRegex", withPicker((p) => p.toggle("regex"))),
    vscode.commands.registerCommand("vscope.toggleMatchCase", withPicker((p) => p.toggle("matchCase"))),
    vscode.commands.registerCommand("vscope.toggleWholeWord", withPicker((p) => p.toggle("wholeWord"))),
    vscode.commands.registerCommand("vscope.editInclude", withPicker((p) => p.editFilter("include"))),
    vscode.commands.registerCommand("vscope.editExclude", withPicker((p) => p.editFilter("exclude"))),
    vscode.commands.registerCommand("vscope.closeFilter", withPicker((p) => p.endFilterEdit())),
    vscode.commands.registerCommand("vscope.cancel", withPicker((p) => p.cancel())),
  );
}

export function deactivate() {
  current?.close();
}

function selectionText(): string {
  const ed = vscode.window.activeTextEditor;
  if (!ed || ed.selection.isEmpty) return "";
  const t = ed.document.getText(ed.selection);
  return t.includes("\n") ? "" : t;
}

function wordUnderCursor(): string {
  const ed = vscode.window.activeTextEditor;
  if (!ed) return "";
  const r = ed.document.getWordRangeAtPosition(ed.selection.active);
  return r ? ed.document.getText(r) : "";
}

function searchContext(): SearchContext | undefined {
  const cfg = vscode.workspace.getConfiguration("vscope");
  let roots = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri.fsPath);
  if (roots.length === 0) {
    const doc = vscode.window.activeTextEditor?.document;
    if (doc?.uri.scheme === "file") roots = [path.dirname(doc.uri.fsPath)];
  }
  if (roots.length === 0) return undefined;
  return { rg: findRipgrep(vscode.env.appRoot), roots, extraArgs: cfg.get<string[]>("extraRipgrepArgs", []) };
}

class Picker {
  private quickPick: vscode.QuickPick<ResultItem>;
  private ctx: SearchContext | undefined;
  private items: ResultItem[] = [];
  private normal = false;
  /** In normal mode the query is frozen; typed characters are read as commands, then removed. */
  private frozenQuery = "";
  private pendingG = false;
  private ignoreChange = false;
  private cancelGrep?: () => void;
  private debounce?: NodeJS.Timeout;
  private previewTimer?: NodeJS.Timeout;
  private scrollTimer?: NodeJS.Timeout;
  /** Where a move is headed while the list is briefly parked on the look-ahead item (see moveTo). */
  private target = -1;
  private searchId = 0;
  private accepted = false;
  private cancelled = false;
  private closed = false;
  private filterBox?: vscode.InputBox;
  private filterField: FilterField = "include";
  /** Result to select once enough results have arrived, when resuming a search. */
  private restoreIndex: number;
  private origin?: { uri: vscode.Uri; selection: vscode.Selection; column?: vscode.ViewColumn };
  /** Tabs open before the picker, as "viewColumn uri", so a preview in another group isn't mistaken for one. */
  private openBefore: Set<string>;
  private previewed = new Set<string>();

  constructor(query: string, index: number, startNormal?: boolean) {
    this.restoreIndex = index;
    this.ctx = searchContext();
    const ed = vscode.window.activeTextEditor;
    if (ed) this.origin = { uri: ed.document.uri, selection: ed.selection, column: ed.viewColumn };
    this.openBefore = new Set(openTabKeys());

    const quickPick = vscode.window.createQuickPick<ResultItem>();
    this.quickPick = quickPick;
    quickPick.matchOnDescription = false;
    quickPick.matchOnDetail = false;
    (quickPick as any).sortByLabel = false; // keep ripgrep's order
    quickPick.value = query;

    quickPick.onDidChangeValue((v) => this.onValue(v));
    quickPick.onDidChangeActive((a) => this.onActive(a[0]));
    quickPick.onDidAccept(() => (this.normal ? this.accept(false) : this.setNormal(true)));
    quickPick.onDidHide(() => this.onHide());
    quickPick.onDidTriggerButton((b) => {
      const { toggleName, filter } = b as { toggleName?: Toggle; filter?: FilterField };
      if (toggleName) this.toggle(toggleName);
      else if (filter) this.editFilter(filter);
    });

    const cfg = vscode.workspace.getConfiguration("vscope");
    this.setNormal(startNormal ?? cfg.get("startInNormalMode", false));
    vscode.commands.executeCommand("setContext", CTX_ACTIVE, true);
    quickPick.show();
    this.search(query);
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
      vscode.commands.executeCommand("setContext", CTX_FILTER, false);
      box.dispose();
      this.onHide();
    } else this.quickPick.hide();
  }

  // ---------- modes ----------

  setNormal(on: boolean) {
    this.normal = on;
    this.pendingG = false;
    this.frozenQuery = this.quickPick.value;
    vscode.commands.executeCommand("setContext", CTX_NORMAL, on);
    this.updateChrome();
  }

  toggle(t: Toggle) {
    toggles = { ...toggles, [t]: !toggles[t] };
    globalState.update("vscope.toggles", toggles);
    this.updateChrome();
    this.search(this.query(), true);
  }

  editFilter(field: FilterField) {
    const open = this.filterBox;
    if (open) {
      this.saveFilter(open.value);
      if (field === this.filterField) this.endFilterEdit();
      else this.loadFilterField(open, field);
      return;
    }
    // Only one quick input can be up at a time, so the box hides the picker. `filterBox` keeps onHide from
    // tearing the picker down, and dropping vscope.active stops the picker's keys (Esc → normal mode,
    // Ctrl+J, the regex / case / word toggles...) from firing inside the box.
    const box = vscode.window.createInputBox();
    this.filterBox = box;
    box.placeholder = "Folders, files or globs, comma-separated: src, ./docs, *.ts";
    this.loadFilterField(box, field);
    box.onDidAccept(() => {
      this.saveFilter(box.value);
      this.endFilterEdit();
    });
    // Esc is bound to vscope.closeFilter, so a hide that gets here means another quick input opened (Cmd+P)
    // or focus moved away. Close the picker, as its own onHide does in those cases: showing it again would
    // close the quick input that just opened. Also fires when endFilterEdit shows the picker over the box,
    // and when close() disposes the box, both after filterBox is cleared.
    box.onDidHide(() => this.filterBox === box && this.close());
    vscode.commands.executeCommand("setContext", CTX_ACTIVE, false);
    vscode.commands.executeCommand("setContext", CTX_FILTER, true);
    box.show();
  }

  private loadFilterField(box: vscode.InputBox, field: FilterField) {
    this.filterField = field;
    box.title = field === "include" ? "Files to include" : "Files to exclude";
    box.value = fileFilters[field];
  }

  private saveFilter(value: string) {
    const v = value.trim();
    if (v === fileFilters[this.filterField]) return;
    fileFilters = { ...fileFilters, [this.filterField]: v };
    workspaceState.update("vscope.fileFilters", fileFilters);
    this.search(this.query(), true);
  }

  endFilterEdit() {
    const box = this.filterBox;
    // vscope.closeFilter's keybinding can still fire in the moment between the box closing and its context
    // key being cleared.
    if (!box) return;
    this.filterBox = undefined;
    vscode.commands.executeCommand("setContext", CTX_FILTER, false);
    vscode.commands.executeCommand("setContext", CTX_ACTIVE, true);
    this.quickPick.show();
    box.dispose();
  }

  private updateChrome() {
    if (!this.ctx) {
      this.quickPick.title = "Scope: open a folder or a file to search";
      return;
    }
    const { include, exclude } = fileFilters;
    this.quickPick.title = "Live Grep";
    this.quickPick.placeholder = "Search text in files";
    this.quickPick.prompt =
      [include && `in: ${include}`, exclude && `not in: ${exclude}`].filter(Boolean).join("   ·   ") || undefined;
    this.quickPick.buttons = [
      ...(Object.keys(TOGGLE_INFO) as Toggle[]).map((t) => ({
        iconPath: new vscode.ThemeIcon(TOGGLE_INFO[t].icon),
        tooltip: `${TOGGLE_INFO[t].label} (${SHORTCUT_MODIFIER}${TOGGLE_INFO[t].key})`,
        toggle: { checked: toggles[t] },
        location: vscode.QuickInputButtonLocation.Input,
        toggleName: t,
      })),
      {
        iconPath: new vscode.ThemeIcon(include ? "filter-filled" : "filter"),
        tooltip: `Files to include (${SHORTCUT_MODIFIER}I)${include ? `: ${include}` : ""}`,
        location: vscode.QuickInputButtonLocation.Inline,
        filter: "include",
      },
      {
        iconPath: new vscode.ThemeIcon("exclude"),
        tooltip: `Files to exclude (${SHORTCUT_MODIFIER}E)${exclude ? `: ${exclude}` : ""}`,
        location: vscode.QuickInputButtonLocation.Inline,
        filter: "exclude",
      },
    ] as vscode.QuickInputButton[];
  }

  private onValue(v: string) {
    if (this.ignoreChange) return;
    if (!this.normal) {
      this.search(v.trim());
      return;
    }
    // Normal mode: whatever was typed is a command. Work out which key, then restore the query.
    // (Restoring the query can echo back as another change event; ignore that one.)
    if (v === this.frozenQuery) return;
    const typed = insertedChar(this.frozenQuery, v);
    this.ignoreChange = true;
    this.quickPick.value = this.frozenQuery;
    this.ignoreChange = false;
    if (typed) this.normalKey(typed);
  }

  private normalKey(k: string) {
    if (k !== "g") this.pendingG = false;
    switch (k) {
      case "j":
        return this.move(1);
      case "k":
        return this.move(-1);
      case "G":
        return this.moveTo(Number.MAX_SAFE_INTEGER);
      case "g":
        if (this.pendingG) this.moveTo(0);
        this.pendingG = !this.pendingG;
        return;
      case "l":
        return this.accept(false);
      case "s":
      case "v":
        return this.accept(true);
      case "i":
      case "a":
      case "/":
        return this.setNormal(false);
      case "S":
        this.ignoreChange = true;
        this.quickPick.value = "";
        this.ignoreChange = false;
        this.setNormal(false);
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

  // ---------- movement ----------

  private activeIndex(): number {
    const a = this.quickPick.activeItems[0];
    return a ? this.items.indexOf(a) : -1;
  }

  move(delta: number) {
    if (!this.items.length) return;
    const i = Math.max(0, this.target >= 0 ? this.target : this.activeIndex());
    const n = this.items.length;
    // Single steps wrap around (k on the first result goes to the last, j on the last to the first).
    if (Math.abs(delta) === 1) this.moveTo((i + delta + n) % n);
    else this.moveTo(i + delta);
  }

  moveTo(i: number) {
    if (!this.items.length) return;
    const index = Math.max(0, Math.min(this.items.length - 1, i));
    // Like Vim's scrolloff: keep `scrollOff` rows visible past the selection so it sits mid-list instead of
    // at the edge. The API can't scroll the list, and VS Code only scrolls just enough to show the active
    // item, so first make the item `scrollOff` rows further on active (scrolling it into view), then the
    // real one, which is then already visible and stays put. The extension host merges every quick-pick
    // change made in the same tick into one message, so the second assignment has to wait a tick or the
    // first would never reach the list. The preview is debounced, so the look-ahead item isn't previewed.
    const from = this.target >= 0 ? this.target : this.activeIndex();
    const scrollOff = Math.max(0, vscode.workspace.getConfiguration("vscope").get("scrollOff", 8));
    const lookAhead =
      index >= from ? Math.min(index + scrollOff, this.items.length - 1) : Math.max(index - scrollOff, 0);
    if (this.scrollTimer) clearTimeout(this.scrollTimer);
    this.target = -1;
    if (lookAhead === index) {
      this.quickPick.activeItems = [this.items[index]];
      return;
    }
    this.target = index;
    this.quickPick.activeItems = [this.items[lookAhead]];
    this.scrollTimer = setTimeout(() => {
      this.target = -1;
      if (!this.closed) this.quickPick.activeItems = [this.items[index]];
    }, 0);
  }

  // ---------- searching ----------

  private search(query: string, immediate = false) {
    if (!this.ctx) return;
    const ctx = this.ctx;
    const searchId = ++this.searchId;
    this.cancelGrep?.();
    this.cancelGrep = undefined;
    if (this.debounce) clearTimeout(this.debounce);

    this.updateChrome(); // clears a previous error from the title
    const { pattern, globs } = parseQuery(query);
    if (!pattern) {
      this.setItems([], false);
      this.quickPick.busy = false;
      return;
    }
    this.quickPick.busy = true;
    this.debounce = setTimeout(() => {
      const max = vscode.workspace.getConfiguration("vscope").get("maxResults", 1000);
      let first = true;
      // Excludes go last: when rg globs conflict the later one wins, so "src" in, "src/legacy" out works.
      // rg searches a file that matches any include glob, so a saved include next to a one-off one from the
      // query would widen the search (include src, `foo -- *.py` would add every .py file). The one-off
      // include replaces the saved one instead.
      const queryIncludes = globs.some((g) => !g.startsWith("!"));
      const options = {
        ...toggles,
        globs: [
          ...(queryIncludes ? [] : fileGlobs(fileFilters.include, false)),
          ...globs,
          ...fileGlobs(fileFilters.exclude, true),
        ],
      };
      this.cancelGrep = grep(ctx, pattern, max, {
        onBatch: (batch) => {
          if (this.closed || searchId !== this.searchId) return;
          const items = batch.map((result) => {
            const text = result.text.replace(/\t/g, "  ").trim();
            return {
              label: text.length > 200 ? text.slice(0, 200) + "…" : text || " ",
              description: `${result.relPath}:${result.line}`,
              alwaysShow: true,
              result,
            };
          });
          this.setItems(items, !first);
          first = false;
        },
        onDone: (error) => {
          if (this.closed || searchId !== this.searchId) return;
          if (first) this.setItems([], false);
          this.quickPick.busy = false;
          if (error) {
            log.appendLine(`grep error for ${JSON.stringify(query)}: ${error}`);
            this.quickPick.title = `Scope: ${error}`;
          }
        },
      }, options);
    }, immediate ? 0 : 25);
  }

  private setItems(items: ResultItem[], append: boolean) {
    const keep = append ? this.quickPick.activeItems[0] : undefined;
    this.items = append ? this.items.concat(items) : items;
    this.quickPick.items = this.items;
    if (keep) this.quickPick.activeItems = [keep];
    else if (this.restoreIndex > 0 && this.items.length > this.restoreIndex) {
      this.moveTo(this.restoreIndex);
      this.restoreIndex = 0;
    }
  }

  // ---------- preview in the editor ----------

  private onActive(a: ResultItem | undefined) {
    if (this.previewTimer) clearTimeout(this.previewTimer);
    if (!a) return;
    this.previewTimer = setTimeout(() => this.preview(a.result), 40);
  }

  private async preview(result: GrepResult) {
    if (this.closed) return;
    try {
      const uri = vscode.Uri.file(result.absPath);
      const pos = new vscode.Position(result.line - 1, result.column - 1);
      this.previewed.add(uri.toString());
      const ed = await vscode.window.showTextDocument(uri, {
        preview: true,
        preserveFocus: true,
        viewColumn: this.origin?.column,
        selection: new vscode.Range(pos, pos),
      });
      if (this.closed) return;
      ed.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
      ed.setDecorations(lineHighlight, [new vscode.Range(pos, pos)]);
      ed.setDecorations(matchHighlight, matchRanges(ed.document, pos.line, parseQuery(this.query()).pattern, toggles));
    } catch {
      // Binary or unreadable file: nothing to preview.
    }
  }

  // ---------- opening / closing ----------

  async accept(split: boolean) {
    const a = this.quickPick.activeItems[0];
    if (!a) return;
    this.accepted = true;
    this.saveLast();
    this.quickPick.hide();
    const { result } = a;
    const pos = new vscode.Position(result.line - 1, result.column - 1);
    try {
      const ed = await vscode.window.showTextDocument(vscode.Uri.file(result.absPath), {
        preview: false,
        viewColumn: split ? vscode.ViewColumn.Beside : this.origin?.column,
        selection: new vscode.Range(pos, pos),
      });
      ed.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
    } catch (e: any) {
      vscode.window.showErrorMessage(`Scope: could not open ${result.relPath}: ${e?.message ?? e}`);
    }
  }

  private query(): string {
    return (this.normal ? this.frozenQuery : this.quickPick.value).trim();
  }

  private saveLast() {
    last = { query: this.normal ? this.frozenQuery : this.quickPick.value, index: Math.max(0, this.activeIndex()) };
  }

  private async onHide() {
    if (this.closed || this.filterBox) return;
    this.closed = true;
    if (!this.accepted) this.saveLast();
    this.cancelGrep?.();
    if (this.debounce) clearTimeout(this.debounce);
    if (this.previewTimer) clearTimeout(this.previewTimer);
    vscode.commands.executeCommand("setContext", CTX_ACTIVE, false);
    vscode.commands.executeCommand("setContext", CTX_NORMAL, false);
    for (const ed of vscode.window.visibleTextEditors) {
      ed.setDecorations(lineHighlight, []);
      ed.setDecorations(matchHighlight, []);
    }
    this.quickPick.dispose();
    if (current === this) current = undefined;
    // VS Code only says the picker was hidden, not why. It's also hidden when another quick input opens over
    // it (Cmd+P, Cmd+Shift+P), when focus moves elsewhere, and when a new Scope picker replaces it. In those
    // cases the editors are left alone: restoring would pull focus and close the quick input that just opened.
    if (this.accepted || !this.cancelled) return;

    // Cancelled with Esc or q: close preview tabs we opened and go back to where you were.
    const stray = [];
    for (const g of vscode.window.tabGroups.all)
      for (const t of g.tabs) {
        const uri = (t.input as any)?.uri as vscode.Uri | undefined;
        if (uri && t.isPreview && this.previewed.has(uri.toString()) && !this.openBefore.has(`${g.viewColumn} ${uri}`)) stray.push(t);
      }
    if (stray.length) await vscode.window.tabGroups.close(stray, true);
    if (this.origin) {
      await vscode.window.showTextDocument(this.origin.uri, {
        viewColumn: this.origin.column,
        selection: this.origin.selection,
        preserveFocus: false,
      });
    }
  }
}

/** Every match of `query` on `line`, using the same regex / case / whole-word settings as the search. */
function matchRanges(doc: vscode.TextDocument, line: number, query: string, t: Toggles): vscode.Range[] {
  if (!query || line >= doc.lineCount) return [];
  const text = doc.lineAt(line).text;
  let source = t.regex ? query : query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (t.wholeWord) source = `\\b(?:${source})\\b`;
  let re: RegExp;
  try {
    re = new RegExp(source, t.matchCase ? "g" : "gi");
  } catch {
    return []; // ripgrep regex syntax JS doesn't understand
  }
  const out: vscode.Range[] = [];
  for (const m of text.matchAll(re)) {
    if (m[0].length === 0) continue;
    out.push(new vscode.Range(line, m.index!, line, m.index! + m[0].length));
  }
  return out;
}

function openTabKeys(): string[] {
  const out: string[] = [];
  for (const g of vscode.window.tabGroups.all)
    for (const t of g.tabs) {
      const uri = (t.input as any)?.uri as vscode.Uri | undefined;
      if (uri) out.push(`${g.viewColumn} ${uri}`);
    }
  return out;
}

/** The single character that turns `before` into `after`, if that's what happened. */
function insertedChar(before: string, after: string): string | undefined {
  if (after.length !== before.length + 1) return undefined;
  let i = 0;
  while (i < before.length && before[i] === after[i]) i++;
  return after.slice(0, i) + after.slice(i + 1) === before ? after[i] : undefined;
}
