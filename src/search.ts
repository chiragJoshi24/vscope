import { ChildProcess, spawn } from "child_process";
import * as fs from "fs";
import * as path from "path";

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

export interface GrepResult {
  /** Relative to the workspace root, with the root's folder name in front when there are several. */
  relPath: string;
  absPath: string;
  /** 1-based. */
  line: number;
  /** 1-based, in UTF-16 units like an editor position. */
  column: number;
  text: string;
}

function resolvePath(ctx: SearchContext, p: string): { relPath: string; absPath: string } {
  if (p.startsWith("./") || p.startsWith(".\\")) p = p.slice(2);
  const absPath = path.isAbsolute(p) ? p : path.join(ctx.roots[0], p);
  let relPath = p;
  if (path.isAbsolute(p)) {
    for (const r of ctx.roots) {
      if (absPath.startsWith(r + path.sep)) {
        relPath = ctx.roots.length > 1 ? path.basename(r) + "/" + absPath.slice(r.length + 1) : absPath.slice(r.length + 1);
        break;
      }
    }
  }
  return { relPath: relPath.split(path.sep).join("/"), absPath };
}

export interface GrepCallbacks {
  onBatch(results: GrepResult[]): void;
  onDone(error?: string): void;
}

export interface GrepOptions {
  regex: boolean;
  matchCase: boolean;
  wholeWord: boolean;
  /** rg --glob patterns, e.g. "*.ts" or "!tests/**". */
  globs: string[];
}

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

/** Streams `rg` matches in batches. Call the returned function to cancel. */
export function grep(
  ctx: SearchContext,
  query: string,
  maxResults: number,
  callbacks: GrepCallbacks,
  options: GrepOptions,
): () => void {
  const args = [
    "--line-number",
    "--column",
    "--no-heading",
    "--null",
    "--color",
    "never",
    options.matchCase ? "--case-sensitive" : "--ignore-case",
    ...(options.regex ? [] : ["--fixed-strings"]),
    ...(options.wholeWord ? ["--word-regexp"] : []),
    ...options.globs.flatMap((g) => ["--glob", g]),
    "--max-columns",
    "400",
    "--max-columns-preview",
    ...ctx.extraArgs,
    "--",
    query,
    // Always pass a path: with none, rg reads stdin when it isn't a terminal (as in the extension host)
    // and hangs. With one root we run inside it and pass "." so paths come out short.
    ...(ctx.roots.length > 1 ? ctx.roots : ["."]),
  ];
  let proc: ChildProcess | null = spawn(ctx.rg, args, { stdio: ["ignore", "pipe", "pipe"], cwd: ctx.roots[0] });
  let buf = "";
  let pending: GrepResult[] = [];
  let total = 0;
  let finished = false;
  let stderr = "";
  let timer: NodeJS.Timeout | null = null;

  const flush = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (pending.length) {
      const batch = pending;
      pending = [];
      callbacks.onBatch(batch);
    }
  };
  const finish = (error?: string) => {
    if (finished) return;
    finished = true;
    flush();
    callbacks.onDone(error);
  };

  proc.stdout!.setEncoding("utf8");
  proc.stdout!.on("data", (chunk: string) => {
    if (finished) return;
    buf += chunk;
    let nl: number;
    while ((nl = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, nl);
      buf = buf.slice(nl + 1);
      const pathEnd = line.indexOf("\0");
      if (pathEnd < 0) continue;
      const rest = line.slice(pathEnd + 1);
      const lineEnd = rest.indexOf(":");
      const columnEnd = rest.indexOf(":", lineEnd + 1);
      if (lineEnd < 0 || columnEnd < 0) continue;
      const text = rest.slice(columnEnd + 1).replace(/\r$/, "");
      // rg's --column counts bytes; editor positions count UTF-16 units, so convert or non-ASCII text
      // before the match (Hindi strings, emoji) puts the cursor past it.
      const byteColumn = Number(rest.slice(lineEnd + 1, columnEnd));
      pending.push({
        ...resolvePath(ctx, line.slice(0, pathEnd)),
        line: Number(rest.slice(0, lineEnd)),
        column: Buffer.from(text).subarray(0, byteColumn - 1).toString().length + 1,
        text,
      });
      total++;
      if (total >= maxResults) {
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
