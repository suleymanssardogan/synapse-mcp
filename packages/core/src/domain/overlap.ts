import { WipClaim } from './entities.js';

/** Functions a claim touches, per file. A file that is missing here is claimed as a whole. */
export type ClaimSymbols = Record<string, string[]>;

type ClaimedFiles = Pick<WipClaim, 'files' | 'symbols'>;

/** Import lines are edited by almost every change and git merges them easily, so they never collide. */
export const IMPORTS_SYMBOL = '(imports)';
/** Code outside any named declaration. */
export const TOP_LEVEL_SYMBOL = '(top level)';

const collides = (a: string, b: string) =>
  a !== IMPORTS_SYMBOL && (a === b || a.startsWith(`${b}.`) || b.startsWith(`${a}.`));

export interface FileOverlap {
  file: string;
  /** `same`: the same function, or at least one side claims the whole file. `nearby`: other functions. */
  level: 'same' | 'nearby';
  /** The functions both sides touch. Empty when a whole file is involved. */
  symbols: string[];
}

const symbolsFor = (claim: ClaimedFiles, file: string) =>
  claim.symbols && Object.hasOwn(claim.symbols, file) ? claim.symbols[file] : undefined;

/** The one place that decides whether two claims collide. */
export function overlapsBetween(a: ClaimedFiles, b: ClaimedFiles): FileOverlap[] {
  const theirs = new Set(b.files);
  return a.files
    .filter((file) => theirs.has(file))
    .map((file): FileOverlap => {
      const mine = symbolsFor(a, file);
      const other = symbolsFor(b, file);
      if (!mine?.length || !other?.length) return { file, level: 'same', symbols: [] };
      const symbols = mine.filter((s) => other.some((o) => collides(s, o)));
      return { file, level: symbols.length > 0 ? 'same' : 'nearby', symbols };
    });
}

/** "src/a.ts" or "login in src/a.ts", for messages. */
export function describeOverlap(file: string, symbols: readonly string[] = []): string {
  return symbols.length > 0 ? `${symbols.join(', ')} in ${file}` : file;
}
