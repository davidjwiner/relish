import { getAuthUserId } from '@convex-dev/auth/server';
import {
  abortStream,
  listStreams,
  createThread,
  listUIMessages,
  syncStreams,
  vStreamArgs,
  vOnSaveMessagesArgs,
} from '@convex-dev/agent';
import { paginationOptsValidator, getServiceToken } from 'convex/server';
import { ConvexError, v } from 'convex/values';
import { components, internal } from './_generated/api';
import {
  internalMutation,
  mutation,
  query,
  type QueryCtx,
  type MutationCtx,
} from './_generated/server';
import type { Id } from './_generated/dataModel';
import { musicAgent } from './lib/musicAgent';
import {
  cancel,
  getStatus as getWorkflowStatus,
  type WorkflowId,
} from '@convex-dev/workflow';

async function currentUser(ctx: QueryCtx | MutationCtx) {
  const userId = await getAuthUserId(ctx);
  if (!userId || !(await ctx.db.get(userId)))
    throw new ConvexError('UNAUTHENTICATED');
  return userId;
}
async function ownedThread(
  ctx: QueryCtx | MutationCtx,
  threadId: string,
  userId: Id<'users'>,
) {
  try {
    const thread = await ctx.runQuery(components.agent.threads.getThread, {
      threadId,
    });
    return thread?.userId === userId ? thread : null;
  } catch (error) {
    // Component IDs are opaque; malformed route IDs should render the same
    // unavailable state as a missing thread, without swallowing service errors.
    if (
      error instanceof Error &&
      /ArgumentValidationError|Validator error|Invalid.*ID/i.test(error.message)
    )
      return null;
    throw error;
  }
}

async function clearReplyOutcome(ctx: MutationCtx, threadId: string) {
  const row = await ctx.db
    .query('replyOutcomes')
    .withIndex('by_thread', (q) => q.eq('threadId', threadId))
    .unique();
  if (row) await ctx.db.delete(row._id);
}

async function requireThread(ctx: QueryCtx | MutationCtx, threadId: string) {
  const thread = await ownedThread(ctx, threadId, await currentUser(ctx));
  if (!thread) throw new ConvexError('CONVERSATION_UNAVAILABLE');
  return thread;
}

export const listThreads = query({
  args: { paginationOpts: paginationOptsValidator },
  handler: async (ctx, { paginationOpts }) =>
    ctx.runQuery(components.agent.threads.listThreadsByUserId, {
      userId: await currentUser(ctx),
      paginationOpts,
    }),
});
export const getThread = query({
  args: { threadId: v.string() },
  handler: async (ctx, { threadId }) => {
    const thread = await ownedThread(ctx, threadId, await currentUser(ctx));
    if (!thread) return null;
    const reply = await ctx.db
      .query('replyOutcomes')
      .withIndex('by_thread', (q) => q.eq('threadId', threadId))
      .unique();
    return {
      title: thread.title ?? 'Conversation',
      // 'failed' → retryable; 'exhausted' → out of retries or a hard model error.
      replyFailure:
        reply && (reply.outcome === 'failed' || reply.outcome === 'exhausted')
          ? (reply.outcome as 'failed' | 'exhausted')
          : null,
    };
  },
});
export const deleteThread = mutation({
  args: { threadId: v.string() },
  handler: async (ctx, { threadId }) => {
    await requireThread(ctx, threadId);
    const preferenceState = await ctx.db
      .query('conversationPreferenceState')
      .withIndex('by_thread', (q) => q.eq('threadId', threadId))
      .unique();
    if (preferenceState?.workflowId) {
      const workflowId = preferenceState.workflowId as WorkflowId;
      // A workflow can finish before its completion callback clears this field.
      // `cancel` rejects terminal workflows, but deleting the conversation must
      // remain safe during that short handoff window.
      const status = await getWorkflowStatus(
        ctx,
        components.workflow,
        workflowId,
      );
      if (status.type === 'inProgress')
        await cancel(ctx, components.workflow, workflowId);
    }
    if (preferenceState) await ctx.db.delete(preferenceState._id);
    await clearReplyOutcome(ctx, threadId);
    const streams = await listStreams(ctx, components.agent, {
      threadId,
      includeStatuses: ['streaming'],
    });
    for (const stream of streams)
      await abortStream(ctx, components.agent, {
        streamId: stream.streamId,
        reason: 'Conversation deleted',
      });
    // Remove access immediately while Agent cleans up large histories in batches.
    await ctx.runMutation(components.agent.threads.updateThread, {
      threadId,
      patch: { userId: `deleted:${threadId}` },
    });
    await musicAgent.deleteThreadAsync(ctx, { threadId });
  },
});
// This query is the bridge between Agent's persisted streams and the React hook.
export const listMessages = query({
  args: {
    threadId: v.string(),
    paginationOpts: paginationOptsValidator,
    streamArgs: vStreamArgs,
  },
  handler: async (ctx, args) => {
    // Active subscriptions can rerun after the conversation is deleted.
    if (!(await ownedThread(ctx, args.threadId, await currentUser(ctx))))
      return { page: [], isDone: true, continueCursor: '', streams: undefined };
    const messages = await listUIMessages(ctx, components.agent, args);
    const streams = await syncStreams(ctx, components.agent, {
      ...args,
      includeStatuses: ['streaming', 'aborted', 'finished'],
    });
    return {
      ...messages,
      page: messages.page.filter(
        (m) => m.role === 'user' || m.role === 'assistant',
      ),
      streams,
    };
  },
});
// Save first so a generation failure never loses the user's message.
export const send = mutation({
  args: { threadId: v.optional(v.string()), prompt: v.string() },
  handler: async (ctx, { threadId, prompt }) => {
    const userId = await currentUser(ctx);
    prompt = prompt.trim();
    if (!prompt || prompt.length > 8000)
      throw new ConvexError('INVALID_MESSAGE');
    if (threadId) await requireThread(ctx, threadId);
    else
      threadId = await createThread(ctx, components.agent, {
        userId,
        title: prompt.replace(/\s+/g, ' ').slice(0, 60),
      });
    await clearReplyOutcome(ctx, threadId);
    // Durable turn: the reply job is scheduled in this same transaction, so a
    // saved prompt always gets a reply attempt even if the browser goes away.
    const { messageId } = await musicAgent.saveMessage(ctx, {
      threadId,
      userId,
      prompt,
      skipEmbeddings: true,
      generate: internal.chat.generateReply,
    });
    const [message] = await ctx.runQuery(
      components.agent.messages.getMessagesByIds,
      { messageIds: [messageId] },
    );
    if (!message) throw new Error('Saved user message is unavailable');
    const state = await ctx.db
      .query('conversationPreferenceState')
      .withIndex('by_thread', (q) => q.eq('threadId', threadId))
      .unique();
    const review = {
      userId,
      latestUserOrder: message.order,
      nextReviewAt: Date.now() + 60_000,
      ...(!state?.workflowId ? { lastErrorCode: undefined } : {}),
    };
    if (state) await ctx.db.patch(state._id, review);
    else
      await ctx.db.insert('conversationPreferenceState', {
        ...review,
        threadId,
        processedThroughOrder: -1,
      });
    return { threadId, promptMessageId: messageId };
  },
});
// The durable turn's job. The component schedules it from `send`, records each
// finished step, and on a crash or transient failure re-runs it (after 2s, then
// 10s), replaying recorded steps instead of re-calling the model.
export const generateReply = musicAgent.generateAction({
  maxOutputTokens: 8192,
  maxRetries: 0,
  providerOptions: { convexGateway: { reasoningEffort: 'medium' } },
  prepareCall: async () => {
    try {
      await getServiceToken('ai-gateway');
    } catch {
      // ConvexError = not retried automatically; the turn ends "failed".
      throw new ConvexError('GATEWAY_UNAVAILABLE');
    }
    return {};
  },
});
// Replaces the old browser-driven `generate` action for the Retry button.
export const retry = mutation({
  args: { threadId: v.string() },
  handler: async (ctx, { threadId }) => {
    await requireThread(ctx, threadId);
    await clearReplyOutcome(ctx, threadId);
    return musicAgent.retryGeneration(ctx, { threadId });
  },
});
// Agent calls this after its saves; `ended` arrives once per finished turn.
export const onAgentSave = internalMutation({
  args: vOnSaveMessagesArgs,
  handler: async (ctx, { threadId, ended }) => {
    if (!ended || ended.outcome === 'deleted') return;
    await clearReplyOutcome(ctx, threadId);
    await ctx.db.insert('replyOutcomes', { threadId, ...ended });
  },
});
export const stop = mutation({
  args: { threadId: v.string() },
  handler: async (ctx, { threadId }) => {
    await requireThread(ctx, threadId);
    const streams = await listStreams(ctx, components.agent, {
      threadId,
      includeStatuses: ['streaming'],
    });
    for (const stream of streams)
      await abortStream(ctx, components.agent, {
        streamId: stream.streamId,
        reason: 'Stopped by user',
      });
  },
});
