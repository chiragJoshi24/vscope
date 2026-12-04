export type PickerKind = "grep" | "files";

/** One search result. Grep results have line/col/text; file results have match positions. */
export interface Item {
  /** Path relative to the workspace root (for display). */
  f: string;
  /** Absolute path. */
  a: string;
  /** 1-based line (grep only). */
  l?: number;
  /** 1-based column (grep only). */
  c?: number;
  /** Matched line text (grep only). */
  t?: string;
  /** Indices in `f` that matched the fuzzy query (files only). */
  p?: number[];
}
