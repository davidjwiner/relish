import { convexTest } from 'convex-test';
import agentTest from '@convex-dev/agent/test';
import { getServiceToken } from 'convex/server';
import { describe, expect, it, vi } from 'vitest';
import { listMessages } from '@convex-dev/agent';
import schema from './schema';
import { api, components } from './_generated/api';

vi.mock('convex/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('convex/server')>()),
  getServiceToken: vi.fn(async () => 'test-token'),
}));
vi.mock('@convex-dev/ai-sdk-provider', async () => {
  const { mockModel } = await import('@convex-dev/agent');
  return {
    convexGateway: () =>
      mockModel({
        content: [{ type: 'text', text: 'Try Gregory Alan Isakov.' }],
        chunkDelayInMs: 0,
        initialDelayInMs: 0,
      }),
  };
});

// Durable turns run as scheduled jobs; let them (and follow-ups) finish.
async function drain(t: {
  finishInProgressScheduledFunctions: () => Promise<void>;
}) {
  for (let i = 0; i < 10; i++) {
    await new Promise((r) => setTimeout(r, 5));
    await t.finishInProgressScheduledFunctions();
  }
}

const modules = import.meta.glob('./**/*.ts');
async function setup() {
  const t = convexTest(schema, modules);
  agentTest.register(t);
  const [alice, bob] = await t.run(async (ctx) => [
    await ctx.db.insert('users', { name: 'Alice' }),
    await ctx.db.insert('users', { name: 'Bob' }),
  ]);
  return {
    t,
    alice,
    a: t.withIdentity({ subject: `${alice}|session` }),
    b: t.withIdentity({ subject: `${bob}|session` }),
  };
}
const input = { prompt: 'I like melodic house.' };
describe('Agent chat proof of concept', () => {
  it('rejects unsigned and deleted users', async () => {
    const { t, a, alice } = await setup();
    await expect(t.mutation(api.chat.send, input)).rejects.toThrow(
      'UNAUTHENTICATED',
    );
    await t.run((ctx) => ctx.db.delete(alice));
    await expect(a.mutation(api.chat.send, input)).rejects.toThrow(
      'UNAUTHENTICATED',
    );
  });
  it('isolates history, streams, sending, generation and cancellation', async () => {
    const { a, b } = await setup();
    const saved = await a.mutation(api.chat.send, input);
    expect(
      await b.query(api.chat.getThread, { threadId: saved.threadId }),
    ).toBeNull();
    expect(
      (
        await b.query(api.chat.listThreads, {
          paginationOpts: { cursor: null, numItems: 20 },
        })
      ).page,
    ).toHaveLength(0);
    expect(
      (
        await b.query(api.chat.listMessages, {
          threadId: saved.threadId,
          paginationOpts: { cursor: null, numItems: 30 },
        })
      ).page,
    ).toHaveLength(0);
    await expect(
      b.mutation(api.chat.send, { ...input, threadId: saved.threadId }),
    ).rejects.toThrow('CONVERSATION_UNAVAILABLE');
    await expect(
      b.mutation(api.chat.retry, { threadId: saved.threadId }),
    ).rejects.toThrow('CONVERSATION_UNAVAILABLE');
    await expect(
      b.mutation(api.chat.stop, { threadId: saved.threadId }),
    ).rejects.toThrow('CONVERSATION_UNAVAILABLE');
  });
  it('only lets the owner delete a conversation and removes its messages', async () => {
    const { t, a, b } = await setup();
    const saved = await a.mutation(api.chat.send, input);
    const args = { threadId: saved.threadId };
    await expect(t.mutation(api.chat.deleteThread, args)).rejects.toThrow(
      'UNAUTHENTICATED',
    );
    await expect(b.mutation(api.chat.deleteThread, args)).rejects.toThrow(
      'CONVERSATION_UNAVAILABLE',
    );
    expect(await a.query(api.chat.getThread, args)).not.toBeNull();
    await a.mutation(api.chat.deleteThread, args);
    expect(await a.query(api.chat.getThread, args)).toBeNull();
    expect(
      (
        await a.query(api.chat.listThreads, {
          paginationOpts: { cursor: null, numItems: 20 },
        })
      ).page,
    ).toHaveLength(0);
    expect(
      (
        await a.query(api.chat.listMessages, {
          ...args,
          paginationOpts: { cursor: null, numItems: 30 },
        })
      ).page,
    ).toHaveLength(0);
    const messages = await t.run((ctx) =>
      listMessages(ctx, components.agent, {
        ...args,
        paginationOpts: { cursor: null, numItems: 30 },
      }),
    );
    expect(messages.page).toHaveLength(0);
    await expect(
      a.mutation(api.chat.send, { ...args, ...input }),
    ).rejects.toThrow('CONVERSATION_UNAVAILABLE');
  });
  it('hides long conversations immediately and finishes batched cleanup', async () => {
    vi.useFakeTimers();
    try {
      const { t, a } = await setup();
      const { threadId } = await a.mutation(api.chat.send, input);
      for (let i = 0; i < 105; i++)
        await a.mutation(api.chat.send, { threadId, prompt: `Message ${i}` });
      await a.mutation(api.chat.deleteThread, { threadId });
      expect(await a.query(api.chat.getThread, { threadId })).toBeNull();
      expect(
        (
          await a.query(api.chat.listThreads, {
            paginationOpts: { cursor: null, numItems: 20 },
          })
        ).page,
      ).toHaveLength(0);
      await t.finishAllScheduledFunctions(() => vi.runAllTimers());
      const thread = await t.run((ctx) =>
        ctx.runQuery(components.agent.threads.getThread, { threadId }),
      );
      expect(thread).toBeNull();
      const messages = await t.run((ctx) =>
        listMessages(ctx, components.agent, {
          threadId,
          paginationOpts: { cursor: null, numItems: 30 },
        }),
      );
      expect(messages.page).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
  it('saves and generates directly through Agent without application chat tables', async () => {
    const { t, a } = await setup();
    const saved = await a.mutation(api.chat.send, input);
    await drain(t);
    const messages = await t.run((ctx) =>
      listMessages(ctx, components.agent, {
        threadId: saved.threadId,
        paginationOpts: { cursor: null, numItems: 30 },
      }),
    );
    expect(
      messages.page.filter((m) => m.message?.role === 'user'),
    ).toHaveLength(1);
    expect(
      messages.page.some((m) => m.text?.includes('Gregory Alan Isakov')),
    ).toBe(true);
    await a.mutation(api.chat.send, {
      threadId: saved.threadId,
      prompt: 'Why that artist?',
    });
    await drain(t);
    const page = await a.query(api.chat.listMessages, {
      threadId: saved.threadId,
      paginationOpts: { cursor: null, numItems: 30 },
    });
    expect(page.page.filter((m) => m.role === 'assistant')).toHaveLength(2);
  });
  it('keeps the saved prompt when gateway access fails and retries without resending it', async () => {
    const { t, a } = await setup();
    vi.mocked(getServiceToken).mockRejectedValueOnce(
      new Error('Gateway disabled'),
    );
    const saved = await a.mutation(api.chat.send, input);
    await drain(t);
    // ConvexError failures aren't auto-retried, and since it failed before the
    // model ran there's no assistant message: the outcome comes from the hook.
    expect(
      await a.query(api.chat.getThread, { threadId: saved.threadId }),
    ).toMatchObject({ replyFailure: 'failed' });
    expect(await a.mutation(api.chat.retry, { threadId: saved.threadId })).toBe(
      true,
    );
    await drain(t);
    expect(
      await a.query(api.chat.getThread, { threadId: saved.threadId }),
    ).toMatchObject({ replyFailure: null });
    const page = await a.query(api.chat.listMessages, {
      threadId: saved.threadId,
      paginationOpts: { cursor: null, numItems: 30 },
    });
    expect(page.page.filter((m) => m.role === 'user')).toHaveLength(1);
    expect(page.page.at(-1)).toMatchObject({
      role: 'assistant',
      status: 'success',
    });
  });
  it('validates prompts', async () => {
    const { a } = await setup();
    expect(
      await a.query(api.chat.getThread, { threadId: 'invalid-thread' }),
    ).toBeNull();
    await expect(a.mutation(api.chat.send, { prompt: ' ' })).rejects.toThrow(
      'INVALID_MESSAGE',
    );
    await expect(
      a.mutation(api.chat.send, { prompt: 'a'.repeat(8001) }),
    ).rejects.toThrow('INVALID_MESSAGE');
  });
});
