/**
 * @fileoverview Test-side spelling of the mirror's author stem shield (schema v9):
 * U+E001 after every letter Porter can strip as a suffix's last letter. Written
 * independently of `author-fold.ts` so tests can't inherit its bugs.
 * @module tests/helpers/author-shield
 */
export const SHIELD = '';

/** Shield an already-folded author string the way schema v9 stores it. */
export const shielded = (folded: string): string =>
  folded.replace(/[sdgylirnmectu]/g, (c) => c + SHIELD);
