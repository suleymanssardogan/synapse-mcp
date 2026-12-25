/**
 * Reads the hook payloads of the coding tools Synapse supports and answers in the format each one expects.
 * Field names differ between tools and versions, so reading is lenient and unknown shapes are ignored.
 */
export type HookTool = 'claude' | 'copilot' | 'cursor' | 'codex' | 'gemini' | 'devin';

type Json = Record<string, unknown>;

export interface HookInput extends Json {
  hook_event_name?: string;
  session_id?: string;
  cwd?: string;
  tool_name?: string;
  tool_input?: Json | string;
}

/** One replaced piece of text, or the whole new content of a file. */
export type Change = { from: string; to: string; all?: boolean } | { content: string };

export interface FileEdit {
  path: string;
  /** Undefined when the tool does not say what changes. */
  changes?: Change[];
}

export interface HookEvent {
  kind: 'before' | 'after' | 'end';
  sessionId?: string;
  cwd?: string;
  edits: FileEdit[];
}

const KINDS: Record<string, HookEvent['kind']> = {
  PreToolUse: 'before',
  preToolUse: 'before',
  BeforeTool: 'before',
  PostToolUse: 'after',
  postToolUse: 'after',
  AfterTool: 'after',
  afterFileEdit: 'after',
  SessionEnd: 'end',
  sessionEnd: 'end',
};

/** Some tools call a hook for every tool and ignore its matcher, so reads must be told apart here. */
const EDITS_FILES = /edit|write|create|replace|patch|insert|delete/i;

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (from: Json, ...keys: string[]) => keys.map((k) => from[k]).find((v): v is string => typeof v === 'string');

/** The files and replaced lines of an apply_patch call. */
export function parsePatch(patch: string): FileEdit[] {
  const edits: FileEdit[] = [];
  let current: FileEdit | undefined;
  let from: string[] = [];
  let to: string[] = [];
  const flush = () => {
    if (current?.changes && from.length > 0) current.changes.push({ from: from.join('\n'), to: to.join('\n') });
    else if (current && to.length > 0) current.changes = undefined;
    from = [];
    to = [];
  };
  for (const line of patch.split(/\r?\n/)) {
    const header = /^\*\*\* (Update File|Add File|Delete File|Move to): (.+)$/.exec(line);
    if (header) {
      flush();
      if (header[1] === 'Move to' && current) current.changes = undefined;
      current = { path: header[2]!.trim(), changes: header[1] === 'Update File' ? [] : undefined };
      edits.push(current);
    } else if (line.startsWith('*** End Patch')) {
      flush();
      current = undefined;
    } else if (line.startsWith('@@') || line.startsWith('***')) {
      flush();
    } else if (current?.changes) {
      if (!line.startsWith('+')) from.push(line.slice(1));
      if (!line.startsWith('-')) to.push(line.slice(1));
    }
  }
  flush();
  return edits;
}

function readEdits(input: Json): FileEdit[] {
  const patch = text(input, 'command', 'input', 'patch', 'patchText');
  if (patch?.includes('*** Begin Patch')) return parsePatch(patch);

  const nested = [input.edits, input.replacements].find(Array.isArray)?.filter(isObject) ?? [];
  const path = text(input, 'file_path', 'filePath', 'notebook_path', 'path', 'target_file');
  if (!path) return nested.flatMap(readEdits);

  const changes: Change[] = [];
  for (const part of [input, ...nested]) {
    const content = text(part, 'content', 'contents', 'file_text');
    const from = text(part, 'old_string', 'oldString', 'old_str');
    const to = text(part, 'new_string', 'newString', 'new_str');
    if (content !== undefined) changes.push({ content });
    else if (from && to !== undefined) changes.push({ from, to, all: Boolean(part.replace_all ?? part.replaceAll) });
  }
  return [{ path, changes: changes.length > 0 ? changes : undefined }];
}

export function readHookEvent(input: HookInput): HookEvent | undefined {
  const kind = KINDS[input.hook_event_name ?? ''];
  if (!kind) return undefined;
  const roots = Array.isArray(input.workspace_roots) ? (input.workspace_roots as unknown[]) : [];
  const event: HookEvent = {
    kind,
    // Cursor names the same conversation in every event, but only some events carry a session id.
    sessionId: text(input, 'conversation_id', 'session_id'),
    cwd: input.cwd || roots.find((r): r is string => typeof r === 'string'),
    edits: [],
  };
  if (kind === 'end') return event;
  if (input.tool_name !== undefined && !EDITS_FILES.test(input.tool_name)) return event;

  let details: unknown = input.tool_input ?? input;
  if (typeof details === 'string') {
    try {
      details = JSON.parse(details);
    } catch {
      details = { patch: details };
    }
  }
  if (isObject(details)) event.edits = readEdits(details);
  return event;
}

/** What the guard found out before an edit. */
export type Verdict =
  | { kind: 'clear' }
  /** Teammates work elsewhere in the file: worth telling the agent, not worth stopping. */
  | { kind: 'note'; message: string }
  /** `ask` lets the person decide, `deny` refuses. */
  | { kind: 'ask' | 'deny'; message: string };

export interface HookAnswer {
  stdout?: object;
  stderr?: string;
  exitCode?: number;
}

/** Tools that can put the question to the person themselves. The others only know yes and no. */
export const canAsk = (tool: HookTool) => tool === 'claude' || tool === 'copilot';

export function answerFor(tool: HookTool, verdict: Verdict, format: 'own' | 'claude' = 'own'): HookAnswer {
  if (tool === 'cursor' && format === 'own') {
    // Cursor blocks on an answer it cannot read, so always send a valid one.
    if (verdict.kind === 'clear' || verdict.kind === 'note') return { stdout: { permission: 'allow' } };
    return { stdout: { permission: 'deny', user_message: verdict.message, agent_message: verdict.message } };
  }
  if (verdict.kind === 'clear') return {};
  if (tool === 'gemini') {
    return verdict.kind === 'note' ? {} : { stdout: { decision: 'deny', reason: verdict.message } };
  }
  if (tool === 'devin') {
    return verdict.kind === 'note' ? {} : { stderr: verdict.message, exitCode: 2 };
  }
  return {
    stdout: {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        ...(verdict.kind === 'note'
          ? { additionalContext: verdict.message }
          : { permissionDecision: verdict.kind, permissionDecisionReason: verdict.message }),
      },
    },
  };
}
