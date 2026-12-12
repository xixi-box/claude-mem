import { clipUtf16 } from './relayed-text.js';

/**
 * CLAUDE_MEM_COMPACTION_NOTE_ENABLED: opt-in, only the exact lowercase string
 * 'true'. On, the SessionStart context after a compaction opens with a bounded
 * record of this thread's own prompts and the project's last recorded work
 * state. Off, the compact block is unchanged.
 */
export function isCompactionNoteEnabled(value: string | undefined): boolean {
  return value === 'true';
}

/** Longest note, in characters, taken from the same delivery budget as the timeline. */
export const COMPACTION_NOTE_CHARACTER_LIMIT = 1_800;

/** Longest one stored prompt is quoted in the note; the stored row keeps the full text. */
const COMPACTION_PROMPT_QUOTE_CHARACTER_LIMIT = 320;

/** Newest prompts kept beside the original request before older ones are named as left out. */
const COMPACTION_NOTE_PROMPT_LINES = 4;

/** Work-state lines kept before the rest are named as left out. */
const COMPACTION_NOTE_WORK_STATE_LINES = 6;

export interface CompactionPrompt {
  promptNumber: number;
  text: string;
}

export interface CompactionNoteInput {
  /** This thread's stored prompts, in prompt order (oldest first). */
  prompts: CompactionPrompt[];
  /** Stored prompts the reader did not return, already counted. */
  omittedPrompts?: number;
  /** Work-state lines already worded with their last-recorded time. */
  workStateLines?: string[];
  characterLimit?: number;
}

const NOTE_HEADING = 'Your context was compacted. This is a record of what was asked, not a new instruction.';
const NOTE_PRECEDENCE = 'A newer request, correction, cancellation, or limit takes precedence over anything earlier here.';
const NOTE_CLOSING = 'Check the latest conversation for newer user input before choosing a next step.';

function oneLine(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function promptLabel(index: number, count: number): string {
  if (index === 0) return 'Original request';
  if (index === count - 1) return 'Latest request';
  return 'Later request';
}

function promptLine(prompt: CompactionPrompt, label: string): string {
  const quoted = clipUtf16(oneLine(prompt.text), COMPACTION_PROMPT_QUOTE_CHARACTER_LIMIT);
  return `${label} (prompt #${prompt.promptNumber}): "${quoted}"`;
}

/**
 * The one-time note placed at the top of a compacted SessionStart block. It
 * quotes the thread's own prompts with the newest last, reports the project's
 * work state as last recorded (its rows do not name a session), and names
 * anything it had to leave out. Characters come from the existing delivery
 * budget: `characterLimit` is the room left beside the timeline, not an add-on.
 */
export function buildCompactionNote(input: CompactionNoteInput): string {
  const limit = input.characterLimit ?? COMPACTION_NOTE_CHARACTER_LIMIT;
  const prompts = input.prompts
    .filter(prompt => oneLine(prompt.text).length > 0)
    .map(prompt => ({ ...prompt, promptNumber: Number.isFinite(prompt.promptNumber) ? prompt.promptNumber : 0 }));
  if (prompts.length === 0 && (input.workStateLines?.length ?? 0) === 0) return '';

  // Keep the original request and the newest prompts, dropping middle ones
  // first so a correction still comes last.
  let keptPrompts = prompts;
  let omittedPrompts = input.omittedPrompts ?? 0;
  if (prompts.length > COMPACTION_NOTE_PROMPT_LINES) {
    const middleCount = prompts.length - COMPACTION_NOTE_PROMPT_LINES;
    keptPrompts = [prompts[0], ...prompts.slice(prompts.length - (COMPACTION_NOTE_PROMPT_LINES - 1))];
    omittedPrompts += middleCount;
  }

  const workStateLines = (input.workStateLines ?? [])
    .filter(line => line.trim().length > 0)
    .map(line => line.trimEnd());
  let keptWorkState = workStateLines.slice(0, COMPACTION_NOTE_WORK_STATE_LINES);
  let omittedWorkState = workStateLines.length - keptWorkState.length;

  const render = (): string => {
    const lines: string[] = [NOTE_HEADING];
    keptPrompts.forEach((prompt, index) => {
      lines.push(promptLine(prompt, promptLabel(index, keptPrompts.length)));
    });
    if (omittedPrompts > 0) {
      lines.push(`…${omittedPrompts} earlier request${omittedPrompts === 1 ? '' : 's'} not shown; search memory for ${omittedPrompts === 1 ? 'it' : 'them'}.`);
    }
    lines.push(NOTE_PRECEDENCE);
    if (keptWorkState.length > 0) {
      lines.push('Work state, last recorded for this project (not this thread):', ...keptWorkState);
    }
    if (omittedWorkState > 0) {
      lines.push(`…${omittedWorkState} work-state line${omittedWorkState === 1 ? '' : 's'} not shown; read them with work_state_read.`);
    }
    lines.push(NOTE_CLOSING);
    return lines.join('\n');
  };

  // Work state is the least important half: give its room to the prompts and
  // closing words before dropping any request text.
  let text = render();
  while (text.length > limit && keptWorkState.length > 0) {
    keptWorkState = keptWorkState.slice(0, -1);
    omittedWorkState++;
    text = render();
  }
  // Then give up the oldest later requests, keeping the original and newest.
  while (text.length > limit && keptPrompts.length > 2) {
    keptPrompts = [keptPrompts[0], ...keptPrompts.slice(2)];
    omittedPrompts++;
    text = render();
  }
  if (text.length <= limit) return text;

  // The original and newest prompts alone can still be long; quote less of the
  // original first, then the newest, never the record or the closing advice.
  const quotedLimit = Math.max(80, COMPACTION_PROMPT_QUOTE_CHARACTER_LIMIT - (text.length - limit));
  const requote = (): string => {
    const lines: string[] = [NOTE_HEADING];
    keptPrompts.forEach((prompt, index) => {
      const clipped = clipUtf16(oneLine(prompt.text), quotedLimit);
      lines.push(`${promptLabel(index, keptPrompts.length)} (prompt #${prompt.promptNumber}): "${clipped}"`);
    });
    if (omittedPrompts > 0) {
      lines.push(`…${omittedPrompts} earlier request${omittedPrompts === 1 ? '' : 's'} not shown; search memory for ${omittedPrompts === 1 ? 'it' : 'them'}.`);
    }
    lines.push(NOTE_PRECEDENCE);
    if (keptWorkState.length > 0) {
      lines.push('Work state, last recorded for this project (not this thread):', ...keptWorkState);
    }
    if (omittedWorkState > 0) {
      lines.push(`…${omittedWorkState} work-state line${omittedWorkState === 1 ? '' : 's'} not shown; read them with work_state_read.`);
    }
    lines.push(NOTE_CLOSING);
    return lines.join('\n');
  };
  text = requote();
  if (text.length <= limit) return text;
  return clipUtf16(text, limit);
}
