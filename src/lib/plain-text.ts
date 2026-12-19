/** Undoes the phone keyboard's «smart» quotes and dashes: shells and configs need the plain ones. */
export function plainPunctuation(text: string) {
  return text
    .replace(/[“”„]/g, '"')
    .replace(/[‘’‚]/g, "'")
    .replace(/—/g, '--')
    .replace(/–/g, '-')
    .replace(/…/g, '...')
    .replace(/\u00a0/g, ' ');
}

/**
 * The same for an editor: only for what was just typed. Text that was already in the file,
 * or came in with a paste, stays as it is.
 */
export function plainTyped(prev: string, next: string) {
  if (next === prev) return next;
  let a = 0;
  const max = Math.min(prev.length, next.length);
  while (a < max && prev[a] === next[a]) a++;
  let b = 0;
  while (b < max - a && prev[prev.length - 1 - b] === next[next.length - 1 - b]) b++;
  const typed = next.slice(a, next.length - b);
  if (!typed || typed.length > 3) return next;
  return next.slice(0, a) + plainPunctuation(typed) + next.slice(next.length - b);
}
