import { spawn } from "child_process";
import * as path from "path";

/** How to run ripgrep. */
export interface Ripgrep {
  path: string;
  /** Workspace folders, or the active file's folder when there are none. */
  roots: string[];
  extraArgs: string[];
}

export interface GrepResult {
  /** Relative to its workspace folder, with the folder's name in front when there are several. */
  relativePath: string;
  absolutePath: string;
  /** 1-based. */
  line: number;
  /** 1-based, in bytes, as rg's --column reports it. */
  byteColumn: number;
  text: string;
}

export interface GrepOptions {
  regex: boolean;
  matchCase: boolean;
  wholeWord: boolean;
  /** rg --glob patterns, e.g. "*.ts" or "!tests/**". */
  globs: string[];
}

/** Splits "pattern -- *.ts !tests/**" into the pattern and its file globs. */
export function parseQuery(query: string): { pattern: string; globs: string[] } {
  const separatorIndex = query.indexOf(" -- ");
  if (separatorIndex < 0) return { pattern: query.trim(), globs: [] };
  const filters = query.slice(separatorIndex + 4).trim().split(/\s+/).filter(Boolean);
  return {
    pattern: query.slice(0, separatorIndex).trim(),
    globs: filters.flatMap((filter) =>
      filter.startsWith("!") ? fileGlobs(filter.slice(1), true) : fileGlobs(filter, false),
    ),
  };
}

/**
 * Turns VS Code-style "files to include / exclude" text (comma-separated) into rg --glob args.
 * rg can't take what people type there as is: `-g src` only matches a *file* named src, so nothing under
 * the folder is searched, and `-g ./src/**` matches nothing at all. So, as in VS Code's search, a plain
 * path (no glob characters) means that file or folder anywhere in the tree, and a leading "./" pins a
 * path or glob to the workspace folder (rg anchors globs that start with "/" to its working directory).
 */
export function fileGlobs(text: string, exclude: boolean): string[] {
  // Commas inside {a,b} belong to the glob.
  return text.split(/,(?![^{]*\})/).flatMap((entry) => {
    let entryPath = entry.trim().replace(/\/+$/, "");
    if (!entryPath || entryPath === ".") return [];
    const rooted = entryPath.startsWith("./");
    if (rooted) entryPath = entryPath.slice(2);
    let globs: string[];
    if (/[*?[{]/.test(entryPath)) globs = [rooted ? "/" + entryPath : entryPath];
    else if (rooted) globs = ["/" + entryPath, `/${entryPath}/**`];
    else globs = [`**/${entryPath}`, `**/${entryPath}/**`];
    return exclude ? globs.map((glob) => "!" + glob) : globs;
  });
}

/** Streams `rg` matches in batches. Call the returned function to cancel. */
export function grep(
  ripgrep: Ripgrep,
  pattern: string,
  maxResults: number,
  options: GrepOptions,
  callbacks: { onBatch(results: GrepResult[]): void; onDone(error?: string): void },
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
    ...options.globs.flatMap((glob) => ["--glob", glob]),
    "--max-columns",
    "400",
    "--max-columns-preview",
    ...ripgrep.extraArgs,
    "--",
    pattern,
    // Always pass a path: with none, rg reads stdin when it isn't a terminal (as in the extension host)
    // and hangs.
    ".",
  ];
  let pendingResults: GrepResult[] = [];
  let resultCount = 0;
  let finished = false;
  let flushTimer: NodeJS.Timeout | undefined;
  let runningCount = ripgrep.roots.length;
  let ripgrepError: string | undefined;

  const flush = () => {
    clearTimeout(flushTimer);
    flushTimer = undefined;
    if (pendingResults.length) {
      const batch = pendingResults;
      pendingResults = [];
      callbacks.onBatch(batch);
    }
  };
  const finish = (error?: string) => {
    if (finished) return;
    finished = true;
    for (const child of children) child.kill();
    flush();
    callbacks.onDone(error);
  };

  // One rg per folder, run inside it: rg anchors a glob's leading "/" to its working directory, so a single
  // rg given several folders would pin "./src" to the first folder only.
  const children = ripgrep.roots.map((root) => {
    const child = spawn(ripgrep.path, args, { stdio: ["ignore", "pipe", "pipe"], cwd: root });
    const folderPrefix = ripgrep.roots.length > 1 ? path.basename(root) + "/" : "";
    let unparsed = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => {
      if (finished) return;
      unparsed += chunk;
      let newlineIndex: number;
      while ((newlineIndex = unparsed.indexOf("\n")) >= 0) {
        const outputLine = unparsed.slice(0, newlineIndex);
        unparsed = unparsed.slice(newlineIndex + 1);
        const pathEnd = outputLine.indexOf("\0");
        if (pathEnd < 0) continue;
        const afterPath = outputLine.slice(pathEnd + 1);
        const lineNumberEnd = afterPath.indexOf(":");
        const columnEnd = afterPath.indexOf(":", lineNumberEnd + 1);
        if (lineNumberEnd < 0 || columnEnd < 0) continue;
        // Searching "." makes rg print every path with "./" in front.
        const filePath = outputLine.slice(2, pathEnd);
        pendingResults.push({
          relativePath: folderPrefix + filePath.split(path.sep).join("/"),
          absolutePath: path.join(root, filePath),
          line: Number(afterPath.slice(0, lineNumberEnd)),
          byteColumn: Number(afterPath.slice(lineNumberEnd + 1, columnEnd)),
          text: afterPath.slice(columnEnd + 1).replace(/\r$/, ""),
        });
        if (++resultCount >= maxResults) return finish();
      }
      // First batch fast, then roughly every 40ms.
      if (resultCount <= 60 && pendingResults.length >= 30) flush();
      else flushTimer ??= setTimeout(flush, 40);
    });
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.on("error", (error) => finish(`Could not run ripgrep at ${ripgrep.path}: ${error.message}`));
    child.on("close", (exitCode) => {
      // rg exits 1 when nothing matched; 2 on errors (often partial, e.g. unreadable files). Its regex
      // errors end with the useful part, e.g. "error: unclosed group".
      const stderrLines = stderr.trim().split("\n").map((line) => line.trim()).filter(Boolean);
      if (exitCode === 2 && stderrLines.length) {
        ripgrepError = stderrLines[stderrLines.length - 1].replace(/^error:\s*/, "");
      }
      if (--runningCount === 0) finish(resultCount === 0 ? ripgrepError : undefined);
    });
    return child;
  });

  return () => {
    finished = true;
    clearTimeout(flushTimer);
    for (const child of children) child.kill();
  };
}
