import { join } from "node:path";
import type { loadTelegram } from "../channels/telegram/runtime.ts";
import { SeekerError } from "../core/validation.ts";
import { listenPrivate } from "../hosts/codex-common/listener.ts";
import { privateDirectory, privateSocket } from "../hosts/codex/config.ts";

const socketPath = (dataDir: string) => join(privateDirectory(dataDir), "service.sock");

// Local operator only. The private parent and socket restrict access to the
// same OS user. No browser, native connector session, TCP or forwarded key.
export function listenOperator(dataDir: string, telegram: NonNullable<ReturnType<typeof loadTelegram>>) {
  return listenPrivate(socketPath(dataDir), async (request) => {
    if (request.headers.has("origin")) return new Response(null, { status: 403 });
    if (request.method !== "POST" || new URL(request.url).pathname !== "/telegram/recover") return new Response(null, { status: 404 });
    try {
      await telegram.recoverReceiver();
      return Response.json({ receiver: telegram.receiverStatus() });
    } catch (error) {
      const code = error instanceof SeekerError ? error.code : "telegram_receiver";
      return Response.json({ error: code }, { status: 409 });
    }
  });
}

export function operatorRequest(dataDir: string, path: string, method: "GET" | "POST", timeoutMs: number): Promise<Response> {
  const unix = socketPath(dataDir);
  privateSocket(unix, "service.sock");
  return fetch(`http://seeker${path}`, { unix, method, keepalive: false, redirect: "error", signal: AbortSignal.timeout(timeoutMs) });
}
