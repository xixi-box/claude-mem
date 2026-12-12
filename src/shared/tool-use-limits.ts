/**
 * Soft cap per stored `tool_uses` payload field. The Pro hook envelope already
 * truncates `tool_input` / `tool_response` to 16 KB each on the wire
 * (`cowork/PRO-ENDPOINT-SPEC.md`), but the local worker path does not, and a
 * single Read of a large file would otherwise pin megabytes into a table that
 * — unlike `pending_messages` — is never drained. 64 KB keeps the in-row shape
 * the plan asked for (no blob sidecar) while bounding growth.
 *
 * Shared with the Claude Code result-preview hook: it may point the agent back
 * at a stored row only when the original response fits this cap.
 */
export const MAX_TOOL_PAYLOAD_BYTES = 64 * 1024;
