import { describe, it, expect, mock, beforeEach, afterEach, afterAll } from 'bun:test';
import type { Request, Response } from 'express';
import { SessionStore } from '../../src/services/sqlite/SessionStore.js';
import * as realContextGenerator from '../../src/services/context-generator.js';

const realContextGeneratorSnapshot = { ...realContextGenerator };
const generateContextStub = mock(async (_input: any, _forHuman: boolean) => ({ text: 'TIMELINE', stats: null }));

mock.module('../../src/services/context-generator.js', () => ({
  generateContext: mock(async () => 'TIMELINE'),
  generateContextWithStats: generateContextStub,
}));

import { SearchRoutes } from '../../src/services/worker/http/routes/SearchRoutes.js';

function captureContextInjectHandler(routes: SearchRoutes): (req: Request, res: Response) => void {
  let captured: ((req: Request, res: Response) => void) | undefined;
  routes.setupRoutes({
    get: mock((path: string, handler: (req: Request, res: Response) => void) => {
      if (path === '/api/context/inject') captured = handler;
    }),
    post: mock(() => {}),
    delete: mock(() => {}),
    use: mock(() => {}),
  } as any);
  if (!captured) throw new Error('Failed to capture /api/context/inject handler');
  return captured;
}

function createMockRes() {
  const res: any = {
    setHeader: mock(() => {}),
    send: mock(() => {}),
    status: mock(() => res),
    json: mock(() => {}),
    headersSent: false,
  };
  return res;
}

const ORIGINAL_REQUEST = 'Prepare an editable product catalog and check both page sizes.';
const LATEST_CORRECTION = 'The draft looks good. Keep it private.';

describe('compaction note', () => {
  let store: SessionStore;
  let sessionDbId: number;

  beforeEach(() => {
    generateContextStub.mockClear();
    process.env.CLAUDE_MEM_WELCOME_HINT_ENABLED = 'false';
    process.env.CLAUDE_MEM_COMPACTION_NOTE_ENABLED = 'true';
    store = new SessionStore(':memory:');
    sessionDbId = store.createSDKSession('thread-1', 'catalog-app', ORIGINAL_REQUEST);
    store.saveUserPrompt('thread-1', 1, ORIGINAL_REQUEST, sessionDbId, undefined, undefined, 1_700_000_000_000);
    store.saveUserPrompt('thread-1', 2, LATEST_CORRECTION, sessionDbId, undefined, undefined, 1_700_000_100_000);
    store.appendWorkStateEntry({
      project: 'catalog-app',
      listName: 'catalog',
      fields: { task: 'check second page size', status: 'todo' },
      createdAtEpoch: 1_700_000_200_000,
    });
  });

  afterEach(() => {
    store.close();
    delete process.env.CLAUDE_MEM_WELCOME_HINT_ENABLED;
    delete process.env.CLAUDE_MEM_COMPACTION_NOTE_ENABLED;
    delete process.env.CLAUDE_MEM_WORK_STATE_ENABLED;
  });

  afterAll(() => {
    mock.module('../../src/services/context-generator.js', () => realContextGeneratorSnapshot);
  });

  async function render(query: Record<string, string>): Promise<string> {
    const handler = captureContextInjectHandler(new SearchRoutes({ getSessionStore: () => store } as any));
    const res = createMockRes();
    handler({ query } as unknown as Request, res as unknown as Response);
    await new Promise(resolve => setImmediate(resolve));
    expect(generateContextStub).toHaveBeenCalledTimes(1);
    return ((generateContextStub.mock.calls[0] as unknown[])[0] as { workStateSection: string }).workStateSection;
  }

  it('puts this thread\'s own prompts and project-wide work state into the compact block, newest last', async () => {
    const section = await render({ projects: 'catalog-app', source: 'compact', sessionId: 'thread-1' });

    expect(section).toContain('Your context was compacted.');
    expect(section).toContain('not a new instruction');
    expect(section).toContain(`Original request (prompt #1): "${ORIGINAL_REQUEST}"`);
    expect(section).toContain(`Latest request (prompt #2): "${LATEST_CORRECTION}"`);
    expect(section.indexOf(ORIGINAL_REQUEST)).toBeLessThan(section.indexOf(LATEST_CORRECTION));
    expect(section).toContain('last recorded');
    expect(section).toContain('check second page size');
    expect(section).toContain('project (not this thread)');
  });


  it('quotes only this thread, never a sibling session in the same project', async () => {
    const other = store.createSDKSession('thread-2', 'catalog-app', 'Unrelated sibling request');
    store.saveUserPrompt('thread-2', 1, 'Unrelated sibling request', other, undefined, undefined, 1_700_000_300_000);

    const section = await render({ projects: 'catalog-app', source: 'compact', sessionId: 'thread-1' });

    expect(section).toContain(ORIGINAL_REQUEST);
    expect(section).not.toContain('Unrelated sibling request');
  });

  it('names requests it left out instead of silently dropping them', async () => {
    for (let promptNumber = 3; promptNumber <= 8; promptNumber++) {
      store.saveUserPrompt('thread-1', promptNumber, `Follow-up request ${promptNumber}`,
        sessionDbId, undefined, undefined, 1_700_000_000_000 + promptNumber * 1_000);
    }

    const section = await render({ projects: 'catalog-app', source: 'compact', sessionId: 'thread-1' });

    expect(section).toContain('Original request');
    expect(section).toContain('Latest request');
    expect(section).toContain('Follow-up request 8');
    expect(section).toMatch(/earlier requests? not shown/);
    expect(section).not.toContain('Follow-up request 4');
  });
  it('does not add the note to an ordinary session start', async () => {
    const section = await render({ projects: 'catalog-app', sessionId: 'thread-1' });
    expect(section).not.toContain('Your context was compacted.');
  });

  it('stays off until the opt-in setting is enabled', async () => {
    process.env.CLAUDE_MEM_COMPACTION_NOTE_ENABLED = 'false';
    const section = await render({ projects: 'catalog-app', source: 'compact', sessionId: 'thread-1' });
    expect(section).not.toContain('Your context was compacted.');
  });
});
