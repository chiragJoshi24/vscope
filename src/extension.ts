import * as path from "path";
import * as vscode from "vscode";
import type { Item, PickerKind } from "./protocol";
import { FileIndex, fileGlobs, findRipgrep, grep, parseQuery, SearchContext } from "./search";

const FILE_LIMIT = 300;
const CTX_ACTIVE = "vscope.active";
const CTX_NORMAL = "vscope.normalMode";

interface ScopeItem extends vscode.QuickPickItem {
  item: Item;
}

interface LastSearch {
  kind: PickerKind;
  query: string;
  index: number;
}

let current: Picker | undefined;
let last: LastSearch | undefined;
let fileIndex: { key: string; index: FileIndex } | undefined;
let log: vscode.OutputChannel;
let lineHighlight: vscode.TextEditorDecorationType;

type Toggle = "regex" | "matchCase" | "wholeWord";
interface Toggles {
  regex: boolean;
  matchCase: boolean;
  wholeWord: boolean;
}
let toggles: Toggles = { regex: false, matchCase: false, wholeWord: false };
let state: vscode.Memento;
const TOGGLE_INFO: Record<Toggle, { icon: string; label: string; key: string }> = {
  regex: { icon: "regex", label: "Use Regular Expression", key: "R" },
  matchCase: { icon: "case-sensitive", label: "Match Case", key: "C" },
  wholeWord: { icon: "whole-word", label: "Match Whole Word", key: "W" },
};
let matchHighlight: vscode.TextEditorDecorationType;

type FilterField = "include" | "exclude";
let fileFilters: Record<FilterField, string> = { include: "", exclude: "" };
// Include/exclude paths only make sense for one project, so they're kept per workspace.
let workspaceState: vscode.Memento;

export function activate(context: vscode.ExtensionContext) {
  log = vscode.window.createOutputChannel("Scope");
  state = context.globalState;
  toggles = { ...toggles, ...state.get<Partial<Toggles>>("vscope.toggles", {}) };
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

  const open = (kind: PickerKind, query = "", index = 0, normal?: boolean) => {
    current?.close();
    current = new Picker(kind, query, index, normal);
  };
  const withPicker = (fn: (p: Picker) => void) => () => current && fn(current);

  context.subscriptions.push(
    vscode.commands.registerCommand("vscope.liveGrep", () => open("grep", selectionText())),
    vscode.commands.registerCommand("vscope.findFiles", () => open("files")),
    vscode.commands.registerCommand("vscope.grepWord", () => open("grep", selectionText() || wordUnderCursor())),
    vscode.commands.registerCommand("vscope.resume", () => {
      if (last) open(last.kind, last.query, last.index, true);
      else open("grep");
    }),
    // Keys while the picker is open (bound in package.json).
    vscode.commands.registerCommand("vscope.next", withPicker((p) => p.move(1))),
    vscode.commands.registerCommand("vscope.prev", withPicker((p) => p.move(-1))),
    vscode.commands.registerCommand("vscope.pageDown", withPicker((p) => p.move(10))),
    vscode.commands.registerCommand("vscope.pageUp", withPicker((p) => p.move(-10))),
    vscode.commands.registerCommand("vscope.first", withPicker((p) => p.moveTo(0))),
    vscode.commands.registerCommand("vscope.last", withPicker((p) => p.moveTo(Number.MAX_SAFE_INTEGER))),
    vscode.commands.registerCommand("vscope.normalMode", withPicker((p) => p.setNormal(true))),
    vscode.commands.registerCommand("vscope.insertMode", withPicker((p) => p.setNormal(false))),
    vscode.commands.registerCommand("vscope.open", withPicker((p) => p.accept(false))),
    vscode.commands.registerCommand("vscope.toggleRegex", withPicker((p) => p.toggle("regex"))),
    vscode.commands.registerCommand("vscope.toggleMatchCase", withPicker((p) => p.toggle("matchCase"))),
    vscode.commands.registerCommand("vscope.toggleWholeWord", withPicker((p) => p.toggle("wholeWord"))),
    vscode.commands.registerCommand("vscope.editInclude", withPicker((p) => p.editFilter("include"))),
    vscode.commands.registerCommand("vscope.editExclude", withPicker((p) => p.editFilter("exclude"))),
    vscode.commands.registerCommand("vscope.openSplit", withPicker((p) => p.accept(true))),
    vscode.commands.registerCommand("vscope.cancel", withPicker((p) => p.cancel())),
    vscode.workspace.onDidCreateFiles(() => (fileIndex = undefined)),
    vscode.workspace.onDidDeleteFiles(() => (fileIndex = undefined)),
    vscode.workspace.onDidRenameFiles(() => (fileIndex = undefined)),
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

function getFileIndex(ctx: SearchContext): FileIndex {
  const key = ctx.roots.join("|") + "#" + ctx.extraArgs.join(" ");
  if (!fileIndex || fileIndex.key !== key) fileIndex = { key, index: new FileIndex(ctx) };
  return fileIndex.index;
}

function toQuickPickItem(kind: PickerKind, it: Item): ScopeItem {
  if (kind === "grep") {
    const text = (it.t ?? "").replace(/\t/g, "  ").trim();
    return {
      label: text.length > 200 ? text.slice(0, 200) + "…" : text || " ",
      description: `${it.f}:${it.l}`,
      alwaysShow: true,
      item: it,
    };
  }
  const slash = it.f.lastIndexOf("/");
  return {
    label: it.f.slice(slash + 1),
    description: slash > 0 ? it.f.slice(0, slash) : "",
    alwaysShow: true,
    item: it,
  };
}

class Picker {
  private qp: vscode.QuickPick<ScopeItem>;
  private ctx: SearchContext | undefined;
  private items: ScopeItem[] = [];
  private normal = false;
  /** In normal mode the query is frozen; typed characters are read as commands, then removed. */
  private frozen = "";
  private pendingG = false;
  private ignoreChange = false;
  private cancelGrep?: () => void;
  private debounce?: NodeJS.Timeout;
  private previewTimer?: NodeJS.Timeout;
  private scrollTimer?: NodeJS.Timeout;
  /** Where a move is headed while the list is briefly parked on the look-ahead item (see moveTo). */
  private target = -1;
  private seq = 0;
  private accepted = false;
  private cancelled = false;
  private closed = false;
  private editing = false;
  private wantIndex: number;
  private origin?: { uri: vscode.Uri; selection: vscode.Selection; column?: vscode.ViewColumn };
  private openBefore: Set<string>;
  private previewed = new Set<string>();

  constructor(private kind: PickerKind, query: string, index: number, startNormal?: boolean) {
    this.wantIndex = index;
    this.ctx = searchContext();
    const ed = vscode.window.activeTextEditor;
    if (ed) this.origin = { uri: ed.document.uri, selection: ed.selection, column: ed.viewColumn };
    this.openBefore = new Set(openTabUris());

    const qp = vscode.window.createQuickPick<ScopeItem>();
    this.qp = qp;
    qp.matchOnDescription = false;
    qp.matchOnDetail = false;
    (qp as any).sortByLabel = false; // keep ripgrep / fuzzy order
    qp.value = query;

    qp.onDidChangeValue((v) => this.onValue(v));
    qp.onDidChangeActive((a) => this.onActive(a[0]));
    qp.onDidAccept(() => (this.normal ? this.accept(false) : this.setNormal(true)));
    qp.onDidHide(() => this.onHide());
    qp.onDidTriggerButton((b) => {
      const { option, filter } = b as { option?: Toggle; filter?: FilterField };
      if (option) this.toggle(option);
      else if (filter) this.editFilter(filter);
    });

    const cfg = vscode.workspace.getConfiguration("vscope");
    this.setNormal(startNormal ?? cfg.get("startInNormalMode", false));
    vscode.commands.executeCommand("setContext", CTX_ACTIVE, true);
    qp.show();

    if (!this.ctx) {
      qp.title = "Scope: open a folder or a file to search";
      return;
    }
    if (kind === "files") getFileIndex(this.ctx).load();
    this.search(query);
  }

  cancel() {
    this.cancelled = true;
    this.close();
  }

  close() {
    // While the include/exclude box is up the picker is already hidden, so hide() wouldn't fire onDidHide.
    if (this.editing) {
      this.editing = false;
      this.onHide();
    } else this.qp.hide();
  }

  // ---------- modes ----------

  setNormal(on: boolean) {
    this.normal = on;
    this.pendingG = false;
    this.frozen = this.qp.value;
    vscode.commands.executeCommand("setContext", CTX_NORMAL, on);
    this.updateChrome();
  }

  toggle(t: Toggle) {
    if (this.kind !== "grep") return;
    toggles = { ...toggles, [t]: !toggles[t] };
    state.update("vscope.toggles", toggles);
    this.updateChrome();
    this.search(this.query(), true);
  }

  async editFilter(field: FilterField) {
    if (this.kind !== "grep" || this.editing) return;
    // Only one quick input can be up at a time, so the box hides the picker. `editing` keeps onHide from
    // tearing the picker down, and dropping vscope.active stops the picker's keys (Esc → normal mode,
    // Ctrl+J, Alt+R...) from firing inside the box.
    this.editing = true;
    vscode.commands.executeCommand("setContext", CTX_ACTIVE, false);
    const v = await vscode.window.showInputBox({
      title: field === "include" ? "Files to include" : "Files to exclude",
      prompt: "Comma-separated folders, files or globs, e.g. src, ./docs, *.ts, **/migrations. Empty clears.",
      value: fileFilters[field],
    });
    if (!this.editing) return; // the picker was closed meanwhile
    this.editing = false;
    vscode.commands.executeCommand("setContext", CTX_ACTIVE, true);
    this.qp.show();
    if (v === undefined || v.trim() === fileFilters[field]) return;
    fileFilters = { ...fileFilters, [field]: v.trim() };
    workspaceState.update("vscope.fileFilters", fileFilters);
    this.search(this.query(), true);
  }

  private updateChrome() {
    if (this.kind !== "grep") {
      this.qp.title = "Find Files";
      this.qp.placeholder = "Search files";
      return;
    }
    const { include, exclude } = fileFilters;
    this.qp.title = ["Live Grep", include && `in: ${include}`, exclude && `not in: ${exclude}`].filter(Boolean).join("   ·   ");
    this.qp.placeholder = "Search text in files";
    this.qp.buttons = [
      ...(Object.keys(TOGGLE_INFO) as Toggle[]).map((t) => ({
        iconPath: new vscode.ThemeIcon(TOGGLE_INFO[t].icon),
        tooltip: `${TOGGLE_INFO[t].label} (Alt+${TOGGLE_INFO[t].key})`,
        toggle: { checked: toggles[t] },
        option: t,
      })),
      {
        iconPath: new vscode.ThemeIcon(include ? "filter-filled" : "filter"),
        tooltip: `Files to include (Alt+I)${include ? `: ${include}` : ""}`,
        filter: "include",
      },
      {
        iconPath: new vscode.ThemeIcon("exclude"),
        tooltip: `Files to exclude (Alt+E)${exclude ? `: ${exclude}` : ""}`,
        filter: "exclude",
      },
    ] as vscode.QuickInputButton[];
  }

  private onValue(v: string) {
    if (this.ignoreChange) return;
    if (!this.normal) {
      this.search(v);
      return;
    }
    // Normal mode: whatever was typed is a command. Work out which key, then restore the query.
    // (Restoring the query can echo back as another change event; ignore that one.)
    if (v === this.frozen) return;
    const typed = insertedChar(this.frozen, v);
    this.ignoreChange = true;
    this.qp.value = this.frozen;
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
        this.qp.value = "";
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
    const a = this.qp.activeItems[0];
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
    const n = Math.max(0, Math.min(this.items.length - 1, i));
    // Like Vim's scrolloff: keep `scrollOff` rows visible past the selection so it sits mid-list instead of
    // at the edge. The API can't scroll the list, and VS Code only scrolls just enough to show the active
    // item, so first make the item `scrollOff` rows further on active (scrolling it into view), then the
    // real one, which is then already visible and stays put. The extension host merges every quick-pick
    // change made in the same tick into one message, so the second assignment has to wait a tick or the
    // first would never reach the list. The preview is debounced, so the look-ahead item isn't previewed.
    const cur = this.target >= 0 ? this.target : this.activeIndex();
    const off = Math.max(0, vscode.workspace.getConfiguration("vscope").get("scrollOff", 8));
    const ahead = n >= cur ? Math.min(n + off, this.items.length - 1) : Math.max(n - off, 0);
    if (this.scrollTimer) clearTimeout(this.scrollTimer);
    this.target = -1;
    if (ahead === n) {
      this.qp.activeItems = [this.items[n]];
      return;
    }
    this.target = n;
    this.qp.activeItems = [this.items[ahead]];
    this.scrollTimer = setTimeout(() => {
      this.target = -1;
      if (!this.closed) this.qp.activeItems = [this.items[n]];
    }, 0);
  }

  // ---------- searching ----------

  private search(query: string, immediate = false) {
    if (!this.ctx) return;
    const ctx = this.ctx;
    const seq = ++this.seq;
    this.cancelGrep?.();
    this.cancelGrep = undefined;
    if (this.debounce) clearTimeout(this.debounce);

    if (this.kind === "files") {
      this.qp.busy = true;
      const index = getFileIndex(ctx);
      index.load().then(() => {
        if (this.closed || seq !== this.seq) return;
        const { items } = index.filter(query, FILE_LIMIT);
        this.setItems(items.map((it) => toQuickPickItem("files", it)), false);
        this.qp.busy = false;
      });
      return;
    }

    this.updateChrome(); // clears a previous error from the title
    const { pattern, globs } = parseQuery(query);
    if (!pattern) {
      this.setItems([], false);
      this.qp.busy = false;
      return;
    }
    this.qp.busy = true;
    this.debounce = setTimeout(() => {
      const max = vscode.workspace.getConfiguration("vscope").get("maxResults", 1000);
      let first = true;
      // Excludes go last: when rg globs conflict the later one wins, so "src" in, "src/legacy" out works.
      const opts = {
        ...toggles,
        globs: [...fileGlobs(fileFilters.include, false), ...globs, ...fileGlobs(fileFilters.exclude, true)],
      };
      this.cancelGrep = grep(ctx, pattern, max, {
        onBatch: (batch) => {
          if (this.closed || seq !== this.seq) return;
          this.setItems(batch.map((it) => toQuickPickItem("grep", it)), !first);
          first = false;
        },
        onDone: ({ error }) => {
          if (this.closed || seq !== this.seq) return;
          if (first) this.setItems([], false);
          this.qp.busy = false;
          if (error) {
            log.appendLine(`grep error for ${JSON.stringify(query)}: ${error}`);
            this.qp.title = `Scope: ${error}`;
          }
        },
      }, opts);
    }, immediate ? 0 : 25);
  }

  private setItems(items: ScopeItem[], append: boolean) {
    const keep = append ? this.qp.activeItems[0] : undefined;
    this.items = append ? this.items.concat(items) : items;
    this.qp.items = this.items;
    if (keep) this.qp.activeItems = [keep];
    else if (this.wantIndex > 0 && this.items.length > this.wantIndex) {
      this.moveTo(this.wantIndex);
      this.wantIndex = 0;
    }
  }

  // ---------- preview in the editor ----------

  private onActive(a: ScopeItem | undefined) {
    if (this.previewTimer) clearTimeout(this.previewTimer);
    if (!a) return;
    this.previewTimer = setTimeout(() => this.preview(a.item), 40);
  }

  private async preview(it: Item) {
    if (this.closed) return;
    try {
      const uri = vscode.Uri.file(it.a);
      const pos = new vscode.Position(Math.max(0, (it.l ?? 1) - 1), Math.max(0, (it.c ?? 1) - 1));
      this.previewed.add(uri.toString());
      const ed = await vscode.window.showTextDocument(uri, {
        preview: true,
        preserveFocus: true,
        viewColumn: this.origin?.column,
        selection: new vscode.Range(pos, pos),
      });
      if (this.closed) return;
      ed.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
      ed.setDecorations(lineHighlight, it.l ? [new vscode.Range(pos, pos)] : []);
      ed.setDecorations(matchHighlight, it.l ? matchRanges(ed.document, pos.line, parseQuery(this.query()).pattern, toggles) : []);
    } catch {
      // Binary or unreadable file: nothing to preview.
    }
  }

  // ---------- opening / closing ----------

  async accept(split: boolean) {
    const a = this.qp.activeItems[0];
    if (!a) return;
    this.accepted = true;
    this.saveLast();
    this.qp.hide();
    const it = a.item;
    const pos = new vscode.Position(Math.max(0, (it.l ?? 1) - 1), Math.max(0, (it.c ?? 1) - 1));
    try {
      const ed = await vscode.window.showTextDocument(vscode.Uri.file(it.a), {
        preview: false,
        viewColumn: split ? vscode.ViewColumn.Beside : this.origin?.column,
        selection: new vscode.Range(pos, pos),
      });
      ed.revealRange(new vscode.Range(pos, pos), vscode.TextEditorRevealType.InCenter);
    } catch (e: any) {
      vscode.window.showErrorMessage(`Scope: could not open ${it.f}: ${e?.message ?? e}`);
    }
  }

  private query(): string {
    return (this.normal ? this.frozen : this.qp.value).trim();
  }

  private saveLast() {
    last = { kind: this.kind, query: this.normal ? this.frozen : this.qp.value, index: Math.max(0, this.activeIndex()) };
  }

  private async onHide() {
    if (this.closed || this.editing) return;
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
    this.qp.dispose();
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
        if (uri && t.isPreview && this.previewed.has(uri.toString()) && !this.openBefore.has(uri.toString())) stray.push(t);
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

function openTabUris(): string[] {
  const out: string[] = [];
  for (const g of vscode.window.tabGroups.all)
    for (const t of g.tabs) {
      const uri = (t.input as any)?.uri as vscode.Uri | undefined;
      if (uri) out.push(uri.toString());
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
