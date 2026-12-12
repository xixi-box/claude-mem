import { afterAll, afterEach, beforeEach, describe, expect, it, mock } from 'bun:test';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

// The experiment reads its opt-in from settings.json through loadFromFileOnce().
// Mock that one seam so each case can switch the experiment without touching a
// real data directory.
import * as realHookSettings from '../../../src/shared/hook-settings.js';
const realHookSettingsSnapshot = { ...realHookSettings };

let mockSettings: Record<string, string> = {};
let savedConfigDir: string | undefined;
let tempConfigDirs: string[] = [];

mock.module('../../../src/shared/hook-settings.js', () => ({
  loadFromFileOnce: () => mockSettings,
}));

afterAll(() => {
  mock.module('../../../src/shared/hook-settings.js', () => realHookSettingsSnapshot);
});

beforeEach(() => {
  mockSettings = {};
  savedConfigDir = process.env.CLAUDE_CONFIG_DIR;
  tempConfigDirs = [];
});

afterEach(() => {
  if (savedConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = savedConfigDir;
  for (const dir of tempConfigDirs) rmSync(dir, { recursive: true, force: true });
});

const FAILURE_LINE = 'reconciliation mismatch: expected total 100 but found 99';
const WARNING_LINE = 'warning: 2 rows were written without a verified total';
const SUCCESS_LINE = 'Import completed.';

/** A long Bash stdout with its only failure in the middle, far past any head excerpt. */
function longBashOutput(): string {
  const before = Array.from({ length: 500 }, (_, i) => `progress ${i}: imported batch ${i} successfully`);
  const after = Array.from({ length: 500 }, (_, i) => `cleanup ${i}: no changes`);
  return [
    SUCCESS_LINE,
    ...before,
    FAILURE_LINE,
    WARNING_LINE,
    ...after,
    'Summary: 1000 rows processed',
  ].join('\n');
}

function bashInput(output: string, over: Record<string, unknown> = {}) {
  return {
    sessionId: 'preview-session',
    cwd: '/tmp',
    platform: 'claude-code',
    toolName: 'Bash',
    toolInput: { command: 'npm run import' },
    toolResponse: { stdout: output, stderr: '', interrupted: false, isImage: false },
    toolUseId: 'toolu_preview_1',
    ...over,
  };
}

describe('Claude Code Bash result preview', () => {
  it('replaces a large result with a partial preview that keeps the hidden failure and a retrieval reference', async () => {
    mockSettings = { CLAUDE_MEM_TOOL_RESULT_PREVIEW_ENABLED: 'true' };
    const { getEventHandler } = await import('../../../src/cli/handlers/index.js');
    const { claudeCodeAdapter } = await import('../../../src/cli/adapters/claude-code.js');
    const output = longBashOutput();
    expect(Buffer.byteLength(output, 'utf8')).toBeGreaterThan(20 * 1024);

    const normalized = claudeCodeAdapter.normalizeInput({
      session_id: 'preview-session',
      cwd: '/tmp',
      hook_event_name: 'PostToolUse',
      tool_name: 'Bash',
      tool_input: { command: 'npm run import' },
      tool_response: { stdout: output, stderr: '', interrupted: false, isImage: false },
      tool_use_id: 'toolu_preview_1',
    });
    normalized.platform = 'claude-code';
    const result = await getEventHandler('tool-result-preview').execute(normalized);
    const updated = result.hookSpecificOutput?.updatedToolOutput as { stdout?: string } | undefined;

    expect(updated?.stdout).toBeString();
    const preview = updated!.stdout!;
    expect(preview).toContain('partial');
    expect(preview).toContain(SUCCESS_LINE);
    expect(preview).toContain(FAILURE_LINE);
    expect(preview).toContain(WARNING_LINE);
    expect(preview).toContain('get_tool_uses');
    expect(preview).toContain('toolu_preview_1');
    // The noise immediately before the failure is not itself evidence.
    expect(preview).not.toContain('progress 499: imported batch 499 successfully');
    expect(preview.length).toBeLessThan(output.length / 4);

    const emitted = claudeCodeAdapter.formatOutput(result) as {
      hookSpecificOutput?: { updatedToolOutput?: { stdout?: string } };
    };
    expect(emitted.hookSpecificOutput?.updatedToolOutput?.stdout).toBe(preview);
  });

  it('leaves the result untouched while the experiment is off (the default)', async () => {
    const { getEventHandler } = await import('../../../src/cli/handlers/index.js');
    const result = await getEventHandler('tool-result-preview').execute(bashInput(longBashOutput()));

    expect(result.hookSpecificOutput?.updatedToolOutput).toBeUndefined();
  });

  it('leaves a small Bash result and every non-Bash tool untouched when it is on', async () => {
    mockSettings = { CLAUDE_MEM_TOOL_RESULT_PREVIEW_ENABLED: 'true' };
    const { getEventHandler } = await import('../../../src/cli/handlers/index.js');
    const handler = getEventHandler('tool-result-preview');

    const small = await handler.execute(bashInput('all tests passed\n'));
    expect(small.hookSpecificOutput?.updatedToolOutput).toBeUndefined();

    const read = await handler.execute({
      ...bashInput(longBashOutput()),
      toolName: 'Read',
      toolResponse: { content: longBashOutput() },
    });
    expect(read.hookSpecificOutput?.updatedToolOutput).toBeUndefined();
  });
});


describe('Claude Code persisted Bash output', () => {
  function persistedOutput(text: string): { path: string; response: Record<string, unknown> } {
    const configDir = mkdtempSync(join(tmpdir(), 'claude-mem-preview-persisted-'));
    tempConfigDirs.push(configDir);
    process.env.CLAUDE_CONFIG_DIR = configDir;
    const dir = join(configDir, 'projects', '-tmp', 'preview-session', 'tool-results');
    mkdirSync(dir, { recursive: true });
    const path = join(dir, 'toolu_preview_persisted.txt');
    writeFileSync(path, text);
    return {
      path,
      response: {
        stdout: text.slice(0, 1_000),
        stderr: '',
        interrupted: false,
        isImage: false,
        persistedOutputPath: path,
        persistedOutputSize: Buffer.byteLength(text),
      },
    };
  }

  it('reads the full host-saved log so a middle failure survives, and references that file', async () => {
    mockSettings = { CLAUDE_MEM_TOOL_RESULT_PREVIEW_ENABLED: 'true' };
    const output = longBashOutput() + `\n${'tail '.repeat(12_000)}`;
    const { path, response } = persistedOutput(output);
    const { getEventHandler } = await import('../../../src/cli/handlers/index.js');

    const result = await getEventHandler('tool-result-preview').execute(
      bashInput('', { toolResponse: response }),
    );
    const preview = (result.hookSpecificOutput?.updatedToolOutput as { stdout?: string }).stdout ?? '';

    expect(Buffer.byteLength(output)).toBeGreaterThan(64 * 1024);
    expect(preview).toContain(FAILURE_LINE);
    expect(preview).toContain(path);
    expect(preview).toContain('Read(');
  });

  it('passes an oversized result through when there is no host-saved copy to retrieve', async () => {
    mockSettings = { CLAUDE_MEM_TOOL_RESULT_PREVIEW_ENABLED: 'true' };
    const output = longBashOutput() + `\n${'tail '.repeat(12_000)}`;
    const { getEventHandler } = await import('../../../src/cli/handlers/index.js');

    const result = await getEventHandler('tool-result-preview').execute(bashInput(output));
    expect(result.hookSpecificOutput?.updatedToolOutput).toBeUndefined();
  });

  it('removes private blocks before selecting preview lines', async () => {
    mockSettings = { CLAUDE_MEM_TOOL_RESULT_PREVIEW_ENABLED: 'true' };
    const output = longBashOutput().replace(
      FAILURE_LINE,
      `${FAILURE_LINE}\n<private>do not show this secret</private>`,
    );
    const { getEventHandler } = await import('../../../src/cli/handlers/index.js');

    const result = await getEventHandler('tool-result-preview').execute(bashInput(output));
    const preview = (result.hookSpecificOutput?.updatedToolOutput as { stdout?: string }).stdout ?? '';
    expect(preview).toContain(FAILURE_LINE);
    expect(preview).not.toContain('do not show this secret');
  });
});
