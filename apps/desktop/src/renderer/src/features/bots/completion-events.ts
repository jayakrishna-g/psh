import { RuntimeError } from "cairnly-runtime-bindings/api";
import type { BotMessage } from "./api";

export interface BotCompletionSnapshot {
  request_id: string;
  messages: BotMessage[];
}

function protocolError() {
  return new RuntimeError(502, {
    code: "bots_stream_protocol",
    message: "The bot sent an invalid or unsupported reply event.",
    request_id: "bot-stream",
  });
}

function disconnected() {
  return new RuntimeError(502, {
    code: "bots_stream_disconnected",
    message: "The bot reply stream disconnected before completion.",
    request_id: "bot-stream",
  });
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw protocolError();
  return value as Record<string, unknown>;
}

function snapshot(value: unknown, requestId: string): BotCompletionSnapshot {
  const data = record(value);
  if (
    data.request_id !== requestId ||
    !Array.isArray(data.messages) ||
    data.messages.length !== 2
  )
    throw protocolError();
  const messages = data.messages.map((value, index): BotMessage => {
    const item = record(value);
    if (
      typeof item.id !== "string" ||
      item.id.length > 200 ||
      typeof item.text !== "string" ||
      item.text.length > (index ? 131072 : 4000) ||
      item.request_id !== requestId ||
      typeof item.is_mine !== "boolean" ||
      item.is_mine !== (index === 0) ||
      typeof item.kind !== "string" ||
      item.kind !== (index ? "markdown" : "text") ||
      typeof item.created_at !== "number" ||
      !Number.isSafeInteger(item.created_at) ||
      item.created_at < 0 ||
      !["streaming", "complete", "error", "cancelled", "interrupted"].includes(
        String(item.status),
      ) ||
      (index === 0 && item.status !== "complete") ||
      typeof item.version !== "number" ||
      !Number.isSafeInteger(item.version) ||
      item.version < 0
    )
      throw protocolError();
    return {
      id: item.id,
      text: item.text,
      kind: item.kind,
      is_mine: item.is_mine,
      created_at: item.created_at,
      deleted: false,
      request_id: requestId,
      status: item.status as BotMessage["status"],
      version: item.version,
      ...(typeof item.error_code === "string" || item.error_code === null
        ? {
            error_code:
              typeof item.error_code === "string"
                ? item.error_code.slice(0, 200)
                : null,
          }
        : {}),
    };
  });
  return { request_id: requestId, messages };
}

function read(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  signal: AbortSignal,
): Promise<ReadableStreamReadResult<Uint8Array>> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(disconnected());
    }, 35_000);
    const abort = () => {
      cleanup();
      reject(signal.reason ?? new DOMException("Aborted", "AbortError"));
    };
    const cleanup = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", abort);
    };
    signal.addEventListener("abort", abort, { once: true });
    reader.read().then(
      (value) => {
        cleanup();
        resolve(value);
      },
      (error) => {
        cleanup();
        reject(error);
      },
    );
  });
}

/** Parse the original streamed response; never buffer it through .json(). */
export async function consumeBotCompletionEvents(
  response: Response,
  requestId: string,
  signal: AbortSignal,
  onSnapshot: (value: BotCompletionSnapshot) => void | Promise<void>,
): Promise<void> {
  if (
    !response.body ||
    !response.headers
      .get("Content-Type")
      ?.toLowerCase()
      .startsWith("text/event-stream")
  )
    throw protocolError();
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = "",
    event = "",
    data: string[] = [],
    size = 0,
    version = -1,
    done = false;
  const started = Date.now();
  async function dispatch() {
    if (data.length && (event === "snapshot" || event === "done")) {
      let payload: unknown;
      try {
        payload = JSON.parse(data.join("\n"));
      } catch {
        throw protocolError();
      }
      const value = snapshot(payload, requestId);
      const reply = value.messages[1];
      if (
        reply.version! < version ||
        (event === "done" && reply.status === "streaming")
      )
        throw protocolError();
      version = reply.version!;
      signal.throwIfAborted();
      await onSnapshot(value);
      done = event === "done";
    }
    event = "";
    data = [];
    size = 0;
  }
  try {
    while (!done) {
      signal.throwIfAborted();
      if (Date.now() - started > 350_000) throw disconnected();
      const chunk = await read(reader, signal);
      try {
        pending += decoder.decode(chunk.value, { stream: !chunk.done });
      } catch {
        throw protocolError();
      }
      while (pending.includes("\n")) {
        const end = pending.indexOf("\n");
        const line = pending.slice(0, end).replace(/\r$/, "");
        pending = pending.slice(end + 1);
        size += line.length;
        if (size > 524288) throw protocolError();
        if (!line) await dispatch();
        else if (line.startsWith("event:")) event = line.slice(6).trim();
        else if (line.startsWith("data:"))
          data.push(line.slice(5).replace(/^ /, ""));
        if (done) break;
      }
      if (pending.length + size > 524288) throw protocolError();
      if (chunk.done && !done) throw disconnected();
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}
