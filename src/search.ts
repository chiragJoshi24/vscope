// Search backends. No `vscode` import here so this can be tested with plain Node.

import { ChildProcess, spawn } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { Candidate, fuzzyFilter, makeCandidate } from "./fuzzy";
import type { Item } from "./protocol";

/** Find the ripgrep binary bundled with VS Code, falling back to `rg` on PATH. */
export function findRipgrep(appRoot: string | undefined): string {
  if (appRoot) {
    const exe = process.platform === "win32" ? "rg.exe" : "rg";
    const candidates = [
      path.join(appRoot, "node_modules", "@vscode", "ripgrep", "bin", exe),
      path.join(appRoot, "node_modules.asar.unpacked", "@vscode", "ripgrep", "bin", exe),
      path.join(appRoot, "node_modules", "vscode-ripgrep", "bin", exe),
      path.join(appRoot, "node_modules.asar.unpacked", "vscode-ripgrep", "bin", exe),
    ];
    for (const c of candidates) if (fs.existsSync(c)) return c;
  }
  return "rg";
}

export interface SearchContext {
  rg: string;
  /** Workspace roots. The first one is the cwd; paths are shown relative to it. */
  roots: string[];
  extraArgs: string[];
}

function rootArgs(ctx: SearchContext): string[] {
  // Always pass a path: with none, rg reads stdin when it isn't a terminal (as in the extension host)
  // and hangs. With one root we run inside it and pass "." so paths come out short.
  return ctx.roots.length > 1 ? ctx.roots : ["."];
}

const SPAWN_OPTS = { stdio: ["ignore", "pipe", "pipe"] as ("ignore" | "pipe")[] };

function display(ctx: SearchContext, p: string): { rel: string; abs: string } {
  if (p.startsWith("./") || p.startsWith(".\\")) p = p.slice(2);
  const abs = path.isAbsolute(p) ? p : path.join(ctx.roots[0], p);
  let rel = p;
  if (path.isAbsolute(p)) {
    for (const r of ctx.roots) {
      if (abs.startsWith(r + path.sep)) {
        rel = ctx.roots.length > 1 ? path.basename(r) + "/" + abs.slice(r.length + 1) : abs.slice(r.length + 1);
        break;
      }
    }
  }
  return { rel: rel.split(path.sep).join("/"), abs };
}

export interface GrepCallbacks {
  onBatch(items: Item[]): void;
  onDone(info: { total: number; truncated: boolean; error?: string }): void;
}

/** Streams `rg` matches in batches. Call the returned function to cancel. */
export interface GrepOptions {
  regex: boolean;
  matchCase: boolean;
  wholeWord: boolean;
  /** rg --glob patterns, e.g. "*.ts" or "!tests/**". */
  globs: string[];
}

export const DEFAULT_GREP_OPTIONS: GrepOptions = { regex: false, matchCase: false, wholeWord: false, globs: [] };

/** Splits "pattern -- *.ts !tests/**" into the pattern and its file globs. */
export function parseQuery(q: string): { pattern: string; globs: string[] } {
  const i = q.indexOf(" -- ");
  if (i < 0) return { pattern: q.endsWith(" --") ? q.slice(0, -3) : q, globs: [] };
  const globs = q.slice(i + 4).trim().split(/\s+/).filter(Boolean);
  return {
    pattern: q.slice(0, i),
    globs: globs.flatMap((g) => (g.startsWith("!") ? fileGlobs(g.slice(1), true) : fileGlobs(g, false))),
  };
}

/**
 * Turns VS Code-style "files to include / exclude" text (comma-separated) into rg --glob args.
 * rg can't take what people type there as is: `-g src` only matches a *file* named src, so nothing under
 * the folder is searched, and `-g ./src/**` matches nothing at all. So, as in VS Code's search, a plain
 * path (no glob characters) means that file or folder anywhere in the tree, and a leading "./" pins a
 * path or glob to the workspace root (rg anchors globs that start with "/").
 */
export function fileGlobs(text: string, exclude: boolean): string[] {
  // Commas inside {a,b} belong to the glob.
  return text.split(/,(?![^{]*\})/).flatMap((raw) => {
    let p = raw.trim().replace(/\/+$/, "");
    if (!p || p === ".") return [];
    const rooted = p.startsWith("./");
    if (rooted) p = p.slice(2);
    let globs: string[];
    if (/[*?[{]/.test(p)) globs = [rooted ? "/" + p : p];
    else if (rooted) globs = ["/" + p, `/${p}/**`];
    else globs = [`**/${p}`, `**/${p}/**`];
    return exclude ? globs.map((g) => "!" + g) : globs;
  });
}

export function grep(
  ctx: SearchContext,
  query: string,
  maxResults: number,
  cb: GrepCallbacks,
  opts: GrepOptions = DEFAULT_GREP_OPTIONS,
): () => void {
  const args = [
    "--line-number",
    "--column",
    "--no-heading",
    "--null",
    "--color",
    "never",
    opts.matchCase ? "--case-sensitive" : "--ignore-case",
    ...(opts.regex ? [] : ["--fixed-strings"]),
    ...(opts.wholeWord ? ["--word-regexp"] : []),
    ...opts.globs.flatMap((g) => ["--glob", g]),
    "--max-columns",
    "400",
    "--max-columns-preview",
    ...ctx.extraArgs,
    "--",
    query,
    ...rootArgs(ctx),
  ];
  let proc: ChildProcess | null = spawn(ctx.rg, args, { ...SPAWN_OPTS, cwd: ctx.roots[0] });
  let buf = "";
  let pending: Item[] = [];
  let total = 0;
  let truncated = false;
  let finished = false;
  let stderr = "";
  let timer: NodeJS.Timeout | null = null;

  const flush = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (pending.length) {
      const b = pending;
      pending = [];
      cb.onBatch(b);
    }
  };
  const finish = (error?: string) => {
    if (finished) return;
    finished = true;
    flush();
    cb.onDone({ total, truncated, error });
  };

  proc.stdout!.setEncoding("utf8");
  proc.stdout!.on("data", (chunk: string) => {
    if (finished) return;
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      const z = line.indexOf("\0");
      if (z < 0) continue;
      const rest = line.slice(z + 1);
      const c1 = rest.indexOf(":");
      const c2 = rest.indexOf(":", c1 + 1);
      if (c1 < 0 || c2 < 0) continue;
      const { rel, abs } = display(ctx, line.slice(0, z));
      pending.push({
        f: rel,
        a: abs,
        l: Number(rest.slice(0, c1)),
        c: Number(rest.slice(c1 + 1, c2)),
        t: rest.slice(c2 + 1).replace(/\r$/, ""),
      });
      total++;
      if (total >= maxResults) {
        truncated = true;
        proc?.kill();
        finish();
        return;
      }
    }
    // First batch fast, then roughly every 40ms.
    if (total <= 60 && pending.length >= 30) flush();
    else if (!timer) timer = setTimeout(flush, 40);
  });
  proc.stderr!.on("data", (d) => (stderr += d.toString()));
  proc.on("error", (e) => finish(`Could not run ripgrep: ${e.message}`));
  proc.on("close", (code) => {
    // rg exits 1 when nothing matched; 2 on errors (often partial, e.g. unreadable files).
    const lines = stderr.trim().split("\n").map((l) => l.trim()).filter(Boolean);
    // rg's regex errors end with the useful part, e.g. "error: unclosed group".
    finish(code === 2 && total === 0 && lines.length ? lines[lines.length - 1].replace(/^error:\s*/, "") : undefined);
    proc = null;
  });

  return () => {
    finished = true;
    if (timer) clearTimeout(timer);
    proc?.kill();
    proc = null;
  };
}

/** File list from `rg --files`, with incremental fuzzy filtering. */
export class FileIndex {
  private cands: Candidate[] = [];
  private abs = new Map<string, string>();
  private loading: Promise<void> | null = null;
  private lastQuery = "";
  private lastPool: Candidate[] | null = null;

  constructor(private ctx: SearchContext) {}

  load(): Promise<void> {
    if (this.loading) return this.loading;
    this.loading = new Promise((resolve) => {
      const proc = spawn(this.ctx.rg, ["--files", "--color", "never", ...this.ctx.extraArgs, ...rootArgs(this.ctx)], {
        ...SPAWN_OPTS,
        cwd: this.ctx.roots[0],
      });
      let buf = "";
      const cands: Candidate[] = [];
      proc.stdout!.setEncoding("utf8");
      proc.stdout!.on("data", (chunk: string) => {
        buf += chunk;
        const lines = buf.split("\n");
        buf = lines.pop()!;
        for (const l of lines) {
          if (!l) continue;
          const { rel, abs } = display(this.ctx, l);
          cands.push(makeCandidate(rel));
          this.abs.set(rel, abs);
        }
      });
      const done = () => {
        if (buf) {
          const { rel, abs } = display(this.ctx, buf);
          cands.push(makeCandidate(rel));
          this.abs.set(rel, abs);
        }
        // Shorter paths first so the empty query shows something sensible.
        cands.sort((a, b) => a.text.length - b.text.length || (a.text < b.text ? -1 : 1));
        this.cands = cands;
        this.lastPool = null;
        resolve();
      };
      proc.on("close", done);
      proc.on("error", done);
    });
    return this.loading;
  }

  get size(): number {
    return this.cands.length;
  }

  filter(query: string, limit: number): { items: Item[]; total: number } {
    const q = query.trim();
    // Typing more characters can only narrow the matches, so search the previous pool.
    const base =
      this.lastPool && q.startsWith(this.lastQuery) && !/\s/.test(q.slice(this.lastQuery.length)) && this.lastQuery
        ? this.lastPool
        : this.cands;
    const { matches, pool, total } = fuzzyFilter(q, base, limit);
    this.lastQuery = q;
    this.lastPool = pool;
    return {
      items: matches.map((m) => ({ f: m.cand.text, a: this.abs.get(m.cand.text)!, p: m.positions })),
      total,
    };
  }
}

const BINARY_SNIFF = 8000;
const MAX_PREVIEW_BYTES = 2 * 1024 * 1024;

/** Reads a window of lines around `line` (1-based) for the preview pane. */
export async function readPreview(
  abs: string,
  line: number,
  before = 150,
  after = 250,
): Promise<{ lines: string[]; start: number; error?: string }> {
  try {
    const st = await fs.promises.stat(abs);
    if (st.size > MAX_PREVIEW_BYTES) return { lines: [], start: 1, error: "File too large to preview" };
    const data = await fs.promises.readFile(abs);
    if (data.subarray(0, BINARY_SNIFF).includes(0)) return { lines: [], start: 1, error: "Binary file" };
    const all = data.toString("utf8").split(/\r?\n/);
    const startIdx = Math.max(0, line - 1 - before);
    const endIdx = Math.min(all.length, line - 1 + after);
    return {
      lines: all.slice(startIdx, endIdx).map((l) => (l.length > 1000 ? l.slice(0, 1000) + " …" : l)),
      start: startIdx + 1,
    };
  } catch (e: any) {
    return { lines: [], start: 1, error: e?.message ?? String(e) };
  }
}
