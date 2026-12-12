
import type { Database } from 'bun:sqlite';
import { logger } from '../../../utils/logger.js';
import type { LatestPromptResult } from '../../../types/database.js';
import { DEFAULT_PLATFORM_SOURCE } from '../../../shared/platform-source.js';
import { VISIBLE_USER_PROMPT_SQL } from '../user-prompt-visibility.js';

export function findRecentDuplicateUserPrompt(
  db: Database,
  contentSessionId: string,
  promptText: string,
  windowMs: number,
  sessionDbId?: number
): LatestPromptResult | undefined {
  const cutoffEpoch = Date.now() - windowMs;
  const whereClause = sessionDbId !== undefined ? 'up.session_db_id = ?' : 'up.content_session_id = ?';
  const sessionParam = sessionDbId ?? contentSessionId;
  const stmt = db.prepare(`
    SELECT
      up.*,
      s.memory_session_id,
      s.project,
      COALESCE(s.platform_source, '${DEFAULT_PLATFORM_SOURCE}') as platform_source
    FROM user_prompts up
    JOIN sdk_sessions s ON up.session_db_id = s.id
    WHERE ${whereClause}
      AND up.prompt_text = ?
      AND up.created_at_epoch >= ?
    ORDER BY up.created_at_epoch DESC
    LIMIT 1
  `);

  return (stmt.get(sessionParam, promptText, cutoffEpoch) as LatestPromptResult | null) ?? undefined;
}

export interface CompactionPromptHistory {
  /** The session's opening prompt and its newest prompts, oldest first. */
  prompts: Array<{ promptNumber: number; text: string }>;
  /** Prompts in the session that were not returned. */
  omitted: number;
}

/**
 * The stored prompts a compaction note quotes: this thread's own words only.
 * The first prompt is kept so the original request survives a long session,
 * then the newest prompts follow in order so a correction is last. Rows hidden
 * from every prompt reader (a retried legacy duplicate) are skipped the same
 * way they are skipped elsewhere.
 */
export function getCompactionPromptHistory(
  db: Database,
  contentSessionId: string,
  latestCount = 6,
): CompactionPromptHistory {
  const base = `
    FROM user_prompts up
    WHERE up.content_session_id = ?
      AND up.prompt_text IS NOT NULL
      AND length(trim(up.prompt_text)) > 0
      AND ${VISIBLE_USER_PROMPT_SQL}`;
  const total = (db.prepare(`SELECT COUNT(*) AS count ${base}`).get(contentSessionId) as { count: number }).count;
  if (total === 0) return { prompts: [], omitted: 0 };

  const select = 'SELECT up.id, up.prompt_number AS promptNumber, up.prompt_text AS text';
  const order = 'ORDER BY up.prompt_number ASC, up.created_at_epoch ASC, up.id ASC';
  const first = db.prepare(`${select} ${base} ${order} LIMIT 1`).get(contentSessionId) as
    { id: number; promptNumber: number; text: string } | undefined;
  const latest = db.prepare(`${select} ${base} ORDER BY up.prompt_number DESC, up.created_at_epoch DESC, up.id DESC LIMIT ?`)
    .all(contentSessionId, Math.max(1, Math.floor(latestCount))) as Array<{ id: number; promptNumber: number; text: string }>;

  const byId = new Map<number, { promptNumber: number; text: string }>();
  for (const row of [...latest].reverse()) byId.set(row.id, { promptNumber: row.promptNumber, text: row.text });
  if (first) byId.set(first.id, { promptNumber: first.promptNumber, text: first.text });
  const prompts = [...byId.values()].sort((a, b) => a.promptNumber - b.promptNumber);
  return { prompts, omitted: Math.max(0, total - prompts.length) };
}
