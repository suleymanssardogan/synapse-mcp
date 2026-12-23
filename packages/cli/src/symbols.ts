import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import type { Node, Parser as TreeParser } from '@vscode/tree-sitter-wasm';
import { IMPORTS_SYMBOL, TOP_LEVEL_SYMBOL } from '@synapse-mcp/core';

/** How to read one language: which syntax nodes are named, and which of them contain other named ones. */
interface Grammar {
  wasm: string;
  imports: string[];
  containers: string[];
  leaves: string[];
  /** Nodes that only wrap a declaration, such as `export` or a Python decorator. */
  wrappers: string[];
}

const ECMA = {
  imports: ['import_statement'],
  containers: ['class_declaration', 'abstract_class_declaration', 'internal_module'],
  leaves: [
    'function_declaration',
    'generator_function_declaration',
    'method_definition',
    'public_field_definition',
    'field_definition',
    'interface_declaration',
    'type_alias_declaration',
    'enum_declaration',
    'variable_declarator',
  ],
  wrappers: ['export_statement', 'lexical_declaration', 'variable_declaration', 'expression_statement'],
};
const TS: Grammar = { ...ECMA, wasm: 'typescript' };
const TSX: Grammar = { ...ECMA, wasm: 'tsx' };
const JS: Grammar = { ...ECMA, wasm: 'javascript' };

const GRAMMARS: Record<string, Grammar> = {
  '.ts': TS,
  '.mts': TS,
  '.cts': TS,
  '.tsx': TSX,
  '.js': JS,
  '.jsx': JS,
  '.mjs': JS,
  '.cjs': JS,
  '.py': {
    wasm: 'python',
    imports: ['import_statement', 'import_from_statement', 'future_import_statement'],
    containers: ['class_definition'],
    leaves: ['function_definition', 'assignment'],
    wrappers: ['decorated_definition', 'expression_statement'],
  },
  '.go': {
    wasm: 'go',
    imports: ['import_declaration', 'package_clause'],
    containers: [],
    leaves: ['function_declaration', 'method_declaration', 'type_spec', 'type_alias', 'const_spec', 'var_spec'],
    wrappers: ['type_declaration', 'const_declaration', 'var_declaration', 'var_spec_list'],
  },
  '.java': {
    wasm: 'java',
    imports: ['import_declaration', 'package_declaration'],
    containers: ['class_declaration', 'interface_declaration', 'enum_declaration', 'record_declaration'],
    leaves: ['method_declaration', 'constructor_declaration', 'field_declaration'],
    wrappers: ['enum_body_declarations'],
  },
};

/** Larger files are claimed as a whole instead of being parsed. */
const MAX_BYTES = 1_000_000;

/** 1-based, inclusive line range. */
export type LineRange = [start: number, end: number];

interface Span {
  name: string;
  start: number;
  end: number;
  depth: number;
}

const parsers = new Map<string, Promise<TreeParser>>();
let runtime: Promise<typeof import('@vscode/tree-sitter-wasm')> | undefined;

function loadParser(wasm: string): Promise<TreeParser> {
  let parser = parsers.get(wasm);
  if (!parser) {
    parser = (async () => {
      const main = createRequire(import.meta.url).resolve('@vscode/tree-sitter-wasm');
      runtime ??= import('@vscode/tree-sitter-wasm').then(async (mod) => {
        // Node exposes this CommonJS package under `default`; a bundler may not.
        const api = (mod as unknown as { default?: typeof mod }).default ?? mod;
        await api.Parser.init();
        return api;
      });
      const { Language, Parser } = await runtime;
      const loaded = new Parser();
      loaded.setLanguage(await Language.load(path.join(path.dirname(main), `tree-sitter-${wasm}.wasm`)));
      return loaded;
    })();
    parsers.set(wasm, parser);
  }
  return parser;
}

function namesOf(node: Node): string[] {
  if (node.type === 'field_declaration') {
    // Java: `int a, b;` declares several names.
    return node.childrenForFieldName('declarator').flatMap((d) => d?.childForFieldName('name')?.text ?? []);
  }
  const name = node.childForFieldName('name') ?? node.childForFieldName('property') ?? node.childForFieldName('left');
  if (node.type === 'method_declaration') {
    // Go: methods live outside their type, so take the receiver's type name.
    const type = /([\p{L}_][\p{L}\p{N}_]*)\s*(\[[^\]]*\])?\s*\)$/u.exec(node.childForFieldName('receiver')?.text ?? '');
    if (type) return [`${type[1]}.${name?.text}`];
  }
  return name ? [name.text] : [];
}

/** Lists every named declaration with its lines. */
function spansOf(parent: Node, grammar: Grammar, prefix: string, depth: number, outer?: Node): Span[] {
  const spans: Span[] = [];
  let lead: Node | undefined;
  for (const node of parent.namedChildren) {
    if (!node) continue;
    if (node.type.includes('comment') || node.type === 'decorator') {
      lead ??= node;
      continue;
    }
    // A comment, a decorator or an `export` belongs to the declaration it stands in front of.
    const start = (lead ?? outer ?? node).startPosition.row + 1;
    lead = undefined;
    const end = (outer ?? node).endPosition.row + 1;
    const add = (name: string) => spans.push({ name: `${prefix}${name}`.slice(0, 200), start, end, depth });

    if (grammar.imports.includes(node.type)) {
      add(IMPORTS_SYMBOL);
    } else if (grammar.wrappers.includes(node.type)) {
      const inner = spansOf(node, grammar, prefix, depth, node.namedChildCount === 1 ? (outer ?? node) : undefined);
      if (inner[0]) inner[0].start = Math.min(inner[0]!.start, start);
      spans.push(...inner);
    } else if (grammar.containers.includes(node.type) || grammar.leaves.includes(node.type)) {
      const names = namesOf(node);
      names.forEach(add);
      const body = node.childForFieldName('body');
      if (names[0] && body && grammar.containers.includes(node.type)) {
        spans.push(...spansOf(body, grammar, `${prefix}${names[0]}.`, depth + 1));
      }
    }
  }
  return spans;
}

/** Names the functions on the given lines, or undefined when the file cannot be read reliably. */
export async function symbolsAt(file: string, text: string, ranges: readonly LineRange[]): Promise<string[] | undefined> {
  const grammar = GRAMMARS[path.extname(file).toLowerCase()];
  if (!grammar || text.length > MAX_BYTES) return undefined;
  if (ranges.length === 0) return [];
  const parser = await loadParser(grammar.wasm);
  // The Go grammar rejects a last line without a line break.
  const tree = parser.parse(text.endsWith('\n') ? text : `${text}\n`);
  if (!tree) return undefined;
  try {
    if (tree.rootNode.hasError) return undefined;
    const spans = spansOf(tree.rootNode, grammar, '', 0);
    const lines = text.split('\n');
    const found = new Set<string>();
    for (const [from, to] of ranges) {
      for (let line = from; line <= Math.min(to, lines.length); line++) {
        if (!lines[line - 1]!.trim()) continue;
        const around = spans.filter((s) => s.start <= line && line <= s.end);
        const deepest = Math.max(...around.map((s) => s.depth));
        for (const s of around) if (s.depth === deepest) found.add(s.name);
        if (around.length === 0) found.add(TOP_LEVEL_SYMBOL);
      }
    }
    return [...found];
  } finally {
    tree.delete();
  }
}

/** Joins the names found before and after a change; undefined means "treat it as the whole file". */
async function changed(
  file: string,
  before: string,
  after: string,
  ranges: { before: LineRange[]; after: LineRange[] },
): Promise<string[] | undefined> {
  try {
    const old = await symbolsAt(file, before, ranges.before);
    const now = await symbolsAt(file, after, ranges.after);
    if (!old || !now) return undefined;
    const all = [...new Set([...old, ...now])].sort();
    return all.length > 0 && all.length <= 500 ? all : undefined;
  } catch {
    return undefined; // the parser is a refinement; a whole-file claim is always safe
  }
}

/** The functions that turning `before` into `after` touches, taken as one block of lines. */
export async function symbolsBetween(file: string, before: string, after: string): Promise<string[] | undefined> {
  const a = before.split('\n');
  const b = after.split('\n');
  let head = 0;
  while (head < a.length && head < b.length && a[head] === b[head]) head++;
  let tail = 0;
  while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail++;
  const block = (lines: string[]): LineRange[] => (lines.length - tail > head ? [[head + 1, lines.length - tail]] : []);
  return changed(file, before, after, { before: block(a), after: block(b) });
}

function git(root: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd: root,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
    maxBuffer: 64 * 1024 * 1024,
  });
}

/** The commit this checkout's unmerged work starts from. */
export function forkPoint(root: string): string | undefined {
  for (const ref of ['origin/HEAD', 'origin/main', 'origin/master', 'main', 'master']) {
    try {
      return git(root, ['merge-base', ref, 'HEAD']).trim();
    } catch {
      // try the next name
    }
  }
  try {
    return git(root, ['rev-parse', '--verify', 'HEAD']).trim();
  } catch {
    return undefined;
  }
}

/** The functions of one file that differ from the fork point, uncommitted edits included. */
export async function pendingSymbols(root: string, base: string, file: string): Promise<string[] | undefined> {
  if (!GRAMMARS[path.extname(file).toLowerCase()]) return undefined;
  try {
    const target = path.join(root, file);
    if (fs.statSync(target).size > MAX_BYTES) return undefined;
    // Fails for a file that is new or deleted, and those are claimed as a whole.
    const before = git(root, ['show', `${base}:./${file}`]);
    const after = fs.readFileSync(target, 'utf8');
    const diff = git(root, ['diff', '-U0', '--no-color', '--no-ext-diff', '--no-textconv', base, '--', file]);
    const ranges = { before: [] as LineRange[], after: [] as LineRange[] };
    for (const m of diff.matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
      const range = (start?: string, count = '1'): LineRange[] =>
        Number(count) > 0 ? [[Number(start), Number(start) + Number(count) - 1]] : [];
      ranges.before.push(...range(m[1], m[2]));
      ranges.after.push(...range(m[3], m[4]));
    }
    return await changed(file, before, after, ranges);
  } catch {
    return undefined;
  }
}
