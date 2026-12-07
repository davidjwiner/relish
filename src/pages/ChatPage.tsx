import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate, useParams } from 'react-router-dom';
import { useMutation, useQuery, useConvexConnectionState } from 'convex/react';
import {
  useUIMessages,
  optimisticallySendMessage,
} from '@convex-dev/agent/react';
import {
  AssistantRuntimeProvider,
  useExternalStoreRuntime,
} from '@assistant-ui/react';
import { api } from '../../convex/_generated/api';
import { ChatThread } from '../chat/Thread';
import { useChatDrafts } from '../chat/ChatDrafts';
import { toChatMessage } from '../chat/messageAdapter';
import { SlowOperation } from '../components/Recovery';

export function ChatPage() {
  const { threadId } = useParams();
  return <Conversation key={threadId ?? 'new'} initialThreadId={threadId} />;
}
function Conversation({ initialThreadId }: { initialThreadId?: string }) {
  const navigate = useNavigate();
  const drafts = useChatDrafts();
  const [threadId, setThreadId] = useState(initialThreadId);
  const draftKey = initialThreadId ?? 'new';
  const thread = useQuery(api.chat.getThread, threadId ? { threadId } : 'skip');
  const { results, status, loadMore } = useUIMessages(
    api.chat.listMessages,
    threadId && thread ? { threadId } : 'skip',
    { initialNumItems: 30, stream: true },
  );
  const send = useMutation(api.chat.send).withOptimisticUpdate(
    (store, args) => {
      if (args.threadId)
        optimisticallySendMessage(api.chat.listMessages)(store, {
          threadId: args.threadId,
          prompt: args.prompt,
        });
    },
  );
  const retry = useMutation(api.chat.retry);
  const stop = useMutation(api.chat.stop);
  const { isWebSocketConnected: connected } = useConvexConnectionState();
  const [pending, setPending] = useState(false);
  const [saving, setSaving] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [error, setError] = useState('');
  const [draftLength, setDraftLength] = useState(
    () => (drafts.get(draftKey) ?? '').length,
  );
  const busy = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const streaming = results.some((m) => m.status === 'streaming');
  // The reply now runs server-side; its message exists as 'pending' from the
  // moment the turn starts, so the thread itself tells us it's running.
  const replying = results.some((m) => m.status === 'pending');
  const running = pending || replying || streaming;
  const loading =
    !!threadId &&
    (thread === undefined ||
      (thread !== null && status === 'LoadingFirstPage'));
  // A turn can fail before writing any assistant message (e.g. gateway down),
  // so the outcome comes from the server, not from the message list.
  const replyFailure = thread?.replyFailure ?? null;
  const canRetry = replyFailure === 'failed';
  const shownError =
    error ||
    (replyFailure === 'failed'
      ? 'Your message is saved, but the reply didn’t finish. You can retry.'
      : replyFailure === 'exhausted'
        ? 'The reply couldn’t be completed. Try sending your message again.'
        : '');
  async function retryReply() {
    if (!threadId) return;
    setError('');
    try {
      if (!(await retry({ threadId })) && mounted.current)
        setError(
          'This reply can’t be retried. Try sending your message again.',
        );
    } catch {
      if (mounted.current) setError('Couldn’t retry. Please try again.');
    }
  }

  // The core integration: live Agent messages in, assistant-ui send/cancel out.
  const runtime = useExternalStoreRuntime({
    messages: results,
    convertMessage: toChatMessage,
    isRunning: running,
    isLoading: loading,
    isDisabled: saving || (!!threadId && thread === null),
    isSendDisabled: !connected || loading || draftLength > 8000 || running,
    onNew: async (message) => {
      const prompt = message.content
        .filter((p) => p.type === 'text')
        .map((p) => p.text)
        .join('\n')
        .trim();
      if (busy.current || !prompt || prompt.length > 8000) return;
      busy.current = true;
      setSaving(true);
      setPending(true);
      setError('');
      let saved: { threadId: string; promptMessageId: string };
      try {
        saved = await send({ threadId, prompt });
      } catch {
        if (mounted.current) {
          setError(
            'Couldn’t save your message. Check your connection and send again.',
          );
          runtime.thread.composer.setText(prompt);
          setPending(false);
          setSaving(false);
        }
        busy.current = false;
        return;
      }
      if (mounted.current) {
        setThreadId(saved.threadId);
        setSaving(false);
        setPending(false);
        if (!initialThreadId)
          navigate(`/chat/${saved.threadId}`, { replace: true });
      }
      busy.current = false;
    },
    onCancel: async () => {
      if (!threadId) return;
      setStopping(true);
      try {
        await stop({ threadId });
      } catch {
        setError('Couldn’t stop the response. Please try again.');
      } finally {
        setStopping(false);
      }
    },
  });
  useEffect(() => {
    runtime.thread.composer.setText(drafts.get(draftKey) ?? '');
    return runtime.thread.composer.subscribe(() => {
      const text = runtime.thread.composer.getState().text;
      drafts.set(draftKey, text);
      setDraftLength(text.length);
    });
  }, [runtime, drafts, draftKey]);
  if (threadId && thread === null)
    return (
      <div className="flex h-full flex-col items-center justify-center gap-4 p-6">
        <h1 className="text-xl font-semibold">Conversation unavailable</h1>
        <p className="text-sm text-muted">
          This conversation may no longer exist or belong to this account.
        </p>
        <Link
          to="/chat"
          className="rounded-xl bg-ink px-5 py-3 text-sm text-white"
        >
          New chat
        </Link>
      </div>
    );
  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <div className="flex h-full min-h-0 flex-col">
        <header className="flex shrink-0 items-center justify-between gap-4 border-b border-line px-5 py-5 sm:px-8">
          <div className="min-w-0">
            <h1 className="truncate text-base font-semibold">
              {thread?.title || (threadId ? 'Conversation' : 'Chat')}
            </h1>
            <p className="mt-1 text-xs text-muted">
              Your music, in conversation
            </p>
          </div>
          <span className="hidden shrink-0 rounded-full border border-line px-3 py-1 text-xs text-muted sm:block">
            Relish
          </span>
        </header>
        {loading && (
          <div className="px-5">
            <SlowOperation />
          </div>
        )}
        <ChatThread
          running={running}
          canStop={streaming && !stopping}
          stopping={stopping}
          submitting={saving}
          loading={loading}
          error={shownError}
          connected={connected}
          loadingMore={status === 'LoadingMore'}
          onLoadMore={
            status === 'CanLoadMore' || status === 'LoadingMore'
              ? () => loadMore(30)
              : undefined
          }
          onDraftChange={(text) => {
            drafts.set(draftKey, text);
            setDraftLength(text.length);
          }}
          onRetry={!running && canRetry ? () => void retryReply() : undefined}
        />
      </div>
    </AssistantRuntimeProvider>
  );
}
