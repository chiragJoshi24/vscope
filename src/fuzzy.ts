// fzf-v1-style fuzzy matcher: find the tightest subsequence window, then score it.

const SCORE_MATCH = 16;
const BONUS_BOUNDARY = 10;
const BONUS_CAMEL = 8;
const BONUS_CONSECUTIVE = 8;
const BONUS_FIRST_CHAR = 4;
const BONUS_BASENAME = 20;
const BONUS_EXACT = 40;
const PENALTY_GAP_START = 3;
const PENALTY_GAP_EXT = 1;

export interface Candidate {
  text: string;
  lower: string;
  baseStart: number; // index where the basename starts
}

export function makeCandidate(text: string): Candidate {
  return { text, lower: text.toLowerCase(), baseStart: text.lastIndexOf("/") + 1 };
}

export interface Match {
  cand: Candidate;
  score: number;
  positions: number[];
}

function isBoundary(ch: string): boolean {
  return ch === "/" || ch === "_" || ch === "-" || ch === "." || ch === " ";
}

/** Returns null when `query` is not a subsequence of the candidate. */
export function fuzzyMatch(query: string, cand: Candidate, caseSensitive: boolean): Match | null {
  const hay = caseSensitive ? cand.text : cand.lower;
  const n = hay.length;
  const m = query.length;
  if (m === 0) return { cand, score: 0, positions: [] };
  if (m > n) return null;

  // Forward pass: find the end of the first full match.
  let qi = 0;
  let end = -1;
  for (let i = 0; i < n; i++) {
    if (hay.charCodeAt(i) === query.charCodeAt(qi)) {
      qi++;
      if (qi === m) {
        end = i;
        break;
      }
    }
  }
  if (end < 0) return null;

  // Prefer a match that lies entirely within the basename, when one exists.
  let searchEnd = end;
  if (cand.baseStart > 0) {
    let bq = 0;
    let bEnd = -1;
    for (let i = cand.baseStart; i < n; i++) {
      if (hay.charCodeAt(i) === query.charCodeAt(bq)) {
        bq++;
        if (bq === m) {
          bEnd = i;
          break;
        }
      }
    }
    if (bEnd >= 0) searchEnd = bEnd;
  }

  // Backward pass from searchEnd: tightest window, collecting positions.
  const positions = new Array<number>(m);
  qi = m - 1;
  for (let i = searchEnd; i >= 0; i--) {
    if (hay.charCodeAt(i) === query.charCodeAt(qi)) {
      positions[qi] = i;
      qi--;
      if (qi < 0) break;
    }
  }

  // Score.
  const text = cand.text;
  let score = 0;
  let prev = -2;
  let consecutive = 0;
  for (let k = 0; k < m; k++) {
    const i = positions[k];
    score += SCORE_MATCH;
    if (i === 0) score += BONUS_BOUNDARY + BONUS_FIRST_CHAR;
    else {
      const pc = text[i - 1];
      const c = text[i];
      if (isBoundary(pc)) score += BONUS_BOUNDARY;
      else if (pc === pc.toLowerCase() && c !== c.toLowerCase()) score += BONUS_CAMEL;
    }
    if (i === prev + 1) {
      consecutive++;
      score += BONUS_CONSECUTIVE + Math.min(consecutive, 4);
    } else {
      consecutive = 0;
      if (k > 0) {
        const gap = i - prev - 1;
        score -= PENALTY_GAP_START + (gap - 1) * PENALTY_GAP_EXT;
      }
    }
    prev = i;
  }
  if (positions[0] >= cand.baseStart) score += BONUS_BASENAME;
  if (positions[0] === cand.baseStart) score += BONUS_FIRST_CHAR;
  // Typing the whole file name (with or without extension) should put that file first.
  const base = hay.slice(cand.baseStart);
  const dot = base.lastIndexOf(".");
  if (query === base || (dot > 0 && query === base.slice(0, dot))) score += BONUS_EXACT;
  return { cand, score, positions };
}

/** Space-separated terms must all match (like Telescope/fzf). Scores are summed. */
export function fuzzyFilter(
  query: string,
  cands: Candidate[],
  limit: number,
): { matches: Match[]; pool: Candidate[]; total: number } {
  const terms = query.trim().split(/\s+/).filter(Boolean);
  if (terms.length === 0) {
    return {
      matches: cands.slice(0, limit).map((cand) => ({ cand, score: 0, positions: [] })),
      pool: cands,
      total: cands.length,
    };
  }
  const prepared = terms.map((t) => {
    const cs = t !== t.toLowerCase();
    return { q: cs ? t : t.toLowerCase(), cs };
  });
  const out: Match[] = [];
  for (const cand of cands) {
    let total = 0;
    let pos: number[] = [];
    let ok = true;
    for (const t of prepared) {
      const r = fuzzyMatch(t.q, cand, t.cs);
      if (!r) {
        ok = false;
        break;
      }
      total += r.score;
      pos = pos.concat(r.positions);
    }
    if (ok) out.push({ cand, score: total, positions: pos });
  }
  const pool = out.map((r) => r.cand);
  const total = out.length;
  out.sort((a, b) => b.score - a.score || a.cand.text.length - b.cand.text.length);
  if (out.length > limit) out.length = limit;
  for (const r of out) r.positions = Array.from(new Set(r.positions)).sort((a, b) => a - b);
  return { matches: out, pool, total };
}
