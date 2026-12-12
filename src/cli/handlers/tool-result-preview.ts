import type { EventHandler, HookResult, NormalizedHookInput } from '../types.js';
import { HOOK_EXIT_CODES } from '../../shared/hook-constants.js';
import { loadFromFileOnce } from '../../shared/hook-settings.js';
import { isObserverCaptureEnabled } from '../../shared/observer-capture.js';
import { shouldTrackProject } from '../../shared/should-track-project.js';
import { shouldSkipAgentObservation } from '../../shared/should-skip-agent-observation.js';
import { isToolSkipped } from '../../shared/is-tool-skipped.js';
import { isShellCommandSkipped } from '../../shared/shell-command-skip.js';
import { MAX_TOOL_PAYLOAD_BYTES, buildBashToolResultPreview } from '../tool-result-preview.js';
import { readClaudePersistedOutputFile } from '../adapters/claude-code-persisted-output.js';

const NOOP: HookResult = { continue: true, suppressOutput: true, exitCode: HOOK_EXIT_CODES.SUCCESS };

function bashText(toolResponse: Record<string, unknown>): string {
  return [toolResponse.stdout, toolResponse.stderr]
    .filter((part): part is string => typeof part === 'string' && part.length > 0)
    .join('\n');
}

export const toolResultPreviewHandler: EventHandler = {
  async execute(input: NormalizedHookInput): Promise<HookResult> {
    if (input.platform !== 'claude-code' || input.toolName !== 'Bash') return NOOP;

    const settings = loadFromFileOnce();
    if (settings.CLAUDE_MEM_TOOL_RESULT_PREVIEW_ENABLED !== 'true') return NOOP;
    if (!isObserverCaptureEnabled(settings)) return NOOP;
    if (!input.cwd || !shouldTrackProject(input.cwd)) return NOOP;
    if (shouldSkipAgentObservation(input.agentId, input.agentType, settings).skip) return NOOP;
    if (isToolSkipped(input.toolName, settings.CLAUDE_MEM_SKIP_TOOLS, input.nativeToolName)) return NOOP;
    if (isShellCommandSkipped(input.toolName, input.toolInput, settings)) return NOOP;

    const response = input.toolResponse;
    if (!response || typeof response !== 'object' || Array.isArray(response)) return NOOP;
    const toolResponse = response as Record<string, unknown>;

    const persisted = readClaudePersistedOutputFile(toolResponse);
    const responseText = bashText(toolResponse);
    const sourceText = persisted?.text ?? responseText;
    if (!sourceText) return NOOP;

    const payloadBytes = Buffer.byteLength(JSON.stringify(toolResponse), 'utf8');
    if (!persisted && (!input.toolUseId || payloadBytes > MAX_TOOL_PAYLOAD_BYTES)) return NOOP;

    const reference = persisted
      ? { persistedOutputPath: persisted.path }
      : { toolUseId: input.toolUseId };

    const preview = buildBashToolResultPreview({
      toolResponse,
      toolInput: input.toolInput,
      sourceText,
      reference,
    });
    if (!preview) return NOOP;

    return {
      continue: true,
      suppressOutput: true,
      hookSpecificOutput: {
        hookEventName: 'PostToolUse',
        updatedToolOutput: preview.updatedToolOutput,
      },
    };
  },
};
