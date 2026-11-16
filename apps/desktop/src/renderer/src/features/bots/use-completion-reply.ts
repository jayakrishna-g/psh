import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { settle } from "@/lib/settle";
import {
  cancelBotCompletion,
  streamBotCompletion,
  watchBotCompletion,
  type BotCompletionSnapshot,
  type BotMessage,
  type BotsConnection,
  type CompanyBot,
} from "./api";

type ReplyState = {
  subscribed: boolean;
  connecting: boolean;
  stopping: boolean;
  disconnected: boolean;
  requestId?: string;
  error?: unknown;
};
const idle: ReplyState = {
  subscribed: false,
  connecting: false,
  stopping: false,
  disconnected: false,
};

/** The Runtime owns generation; this hook owns only the current view's subscription. */
export function useCompletionReply({
  bot,
  connection,
  messages,
  onSnapshot,
  onAccepted,
  onSendError,
}: {
  bot: CompanyBot;
  connection: BotsConnection;
  messages: BotMessage[];
  onSnapshot: (snapshot: BotCompletionSnapshot) => void;
  onAccepted: (text: string, requestId: string) => void;
  onSendError: (error: unknown, text: string, requestId: string) => void;
}) {
  const [state, setState] = useState<ReplyState>(idle);
  const subscriber = useRef<AbortController | null>(null);
  const cancellation = useRef<AbortController | null>(null);
  const attempted = useRef(new Set<string>());
  const mounted = useRef(true);
  const callbacks = useRef({ onSnapshot, onAccepted, onSendError });
  const messagesRef = useRef(messages);
  useLayoutEffect(() => {
    callbacks.current = { onSnapshot, onAccepted, onSendError };
    messagesRef.current = messages;
  }, [onSnapshot, onAccepted, onSendError, messages]);
  const activeReply = messages.find(
    (message) => !message.is_mine && message.status === "streaming",
  );
  const activeId = activeReply?.request_id;

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      subscriber.current?.abort();
      cancellation.current?.abort();
      subscriber.current = null;
      cancellation.current = null;
      attempted.current.clear();
    };
  }, []);

  async function subscribe(requestId: string, text?: string, retry = false) {
    if (subscriber.current || !connection.isCurrent()) return;
    const controller = new AbortController();
    subscriber.current = controller;
    attempted.current.add(requestId);
    setState({ ...idle, subscribed: true, connecting: text !== undefined, requestId });
    let accepted = text === undefined;
    const outcome = await settle(async () => {
      const receive = (snapshot: BotCompletionSnapshot) => {
        if (
          !mounted.current ||
          controller.signal.aborted ||
          !connection.isCurrent()
        )
          return;
        callbacks.current.onSnapshot(snapshot);
        if (!accepted && text !== undefined) {
          accepted = true;
          if (!retry) callbacks.current.onAccepted(text, requestId);
        }
        setState({
          ...idle,
          subscribed: snapshot.messages[1].status === "streaming",
          requestId:
            snapshot.messages[1].status === "streaming" ? requestId : undefined,
        });
      };
      if (text === undefined)
        await watchBotCompletion(
          connection,
          bot,
          requestId,
          controller.signal,
          receive,
        );
      else
        await streamBotCompletion(
          connection,
          bot,
          text,
          requestId,
          controller.signal,
          receive,
        );
    });
    if (subscriber.current === controller) subscriber.current = null;
    if (!outcome.ok) {
      const error = outcome.error;
      if (
        mounted.current &&
        !controller.signal.aborted &&
        connection.isCurrent()
      ) {
        if (!accepted && text !== undefined && !retry)
          callbacks.current.onSendError(error, text, requestId);
        setState({
          ...idle,
          requestId,
          disconnected: accepted,
          error: accepted || retry ? error : undefined,
        });
      }
    }
  }

  useEffect(() => {
    if (
      (bot.kind === "chat_completions" || bot.kind === "a2a") &&
      activeId &&
      !attempted.current.has(activeId)
    )
      void subscribe(activeId);
  }, [activeId, bot.kind]);

  async function stop() {
    const requestId = activeId ?? state.requestId;
    if (!requestId || cancellation.current || !connection.isCurrent()) return;
    const controller = new AbortController();
    cancellation.current = controller;
    setState((previous) => ({ ...previous, stopping: true, error: undefined }));
    const outcome = await settle(() => cancelBotCompletion(
        connection,
        bot,
        requestId,
        controller.signal,
      ));
    if (cancellation.current === controller) cancellation.current = null;
    if (outcome.ok) {
      if (!mounted.current || !connection.isCurrent()) return;
      callbacks.current.onSnapshot(outcome.value);
      subscriber.current?.abort();
      setState(idle);
    } else {
      if (
        mounted.current &&
        !controller.signal.aborted &&
        connection.isCurrent()
      )
        setState((previous) => ({ ...previous, stopping: false, error: outcome.error }));
    }
  }

  return {
    ...state,
    active: Boolean(
      activeId || state.connecting || state.subscribed,
    ),
    start: (text: string, requestId: string) => subscribe(requestId, text),
    stop,
    reconnect: () => {
      if (activeId) void subscribe(activeId);
    },
    retry: (message: BotMessage) => {
      const prompt = messagesRef.current.find(
        (item) => item.is_mine && item.request_id === message.request_id,
      );
      if (prompt && message.request_id)
        void subscribe(message.request_id, prompt.text, true);
    },
  };
}
