/** `docker logs --timestamps` in pieces: only new lines are fetched while following. */

const STAMP = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)\S* /;

const linesOf = (text: string) => text.split('\n').filter((l) => l !== '');

/** Unix second of the newest line: the next piece is asked for from here on. */
export function lastSecond(text: string): number | null {
  const lines = linesOf(text);
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(STAMP);
    const t = m ? Date.parse(`${m[1]}Z`) : NaN;
    if (!Number.isNaN(t)) return Math.floor(t / 1000);
  }
  return null;
}

/**
 * Adds the lines that aren't there yet. `null`: the piece doesn't reach back to what is
 * shown (it was cut at `limit` lines), so there would be a hole between them.
 */
export function addNewLines(text: string, piece: string, limit: number, keep = 20_000) {
  const have = linesOf(text);
  const got = linesOf(piece);
  const known = new Set(have.slice(-5000));
  const fresh = got.filter((l) => !known.has(l));
  if (!fresh.length) return { text, fresh: 0 };
  if (have.length && got.length >= limit && fresh.length === got.length) return null;
  return { text: [...have, ...fresh].slice(-keep).join('\n'), fresh: fresh.length };
}
