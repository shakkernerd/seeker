import type { EventPort } from "../../events.ts";
import { isEventOperation, invokeEvent } from "./event-tools.ts";
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { DeliveryResult, HostAdapter, NativeEnvelope, NativeReturnTarget, ManagerBinding, ManagerOrigin, ManagerPort, ThreadReader, ThreadState } from "../../contracts.ts";
import { ConnectorError, codexRoute, connectorProtocol, identifier, maxWireBytes, onlyKeys, parseInvocation, record, type NativeInvocation } from "./protocol.ts";
import { randomUUID } from "node:crypto";
import { bridgeProtocol, checkedBridgeEndpoint, nativeSendBridge, parseBridgeEndpoint, threadStateBridge, type BridgeEndpoint } from "./native-bridge.ts";
import type { NativeSendArguments, NativeSendOutcome } from "./native.ts";
import { invokeManager } from "./tools.ts";

export interface CodexManagerAccess {
  binding(managerId: string): ManagerBinding | undefined;
  manager(origin: ManagerOrigin): ManagerPort;
  events?(origin: NativeInvocation): EventPort;
}
export interface CodexHostLifecycle {
  connected(registration: unknown): Promise<void>;
  admitted?(registration: unknown): Promise<void>;
  ready?(registration: unknown): void;
}
interface Connection {
  token: string;
  instanceId: string;
  lastSeen: number;
  poll?: (response: Response) => void;
  bindings: Map<string, string>;
  desktop?: unknown;
  /** The connector's native bridge; the wire key stays `helper` for existing connectors. */
  helper?: BridgeEndpoint;
}
function expired(connection: Connection, now: number): boolean {
  return now - connection.lastSeen > 60_000 && !connection.poll;
}

export interface DesktopHostInput {
  deliver(binding: NativeReturnTarget, envelope: NativeEnvelope, signal: AbortSignal): Promise<DeliveryResult>;
  restored?(): void;
  close(): Promise<void>;
}

/** Authenticated host transport. Only individual invocation metadata grants a ManagerPort. */
export class CodexHostAdapter implements HostAdapter {
  readonly #connections = new Map<string, Connection>();
  readonly #invocations = new Map<string, NativeInvocation>();
  #dataDir?: string;
  readonly #timer: ReturnType<typeof setInterval>;
  #closed = false;

  constructor(readonly id: string, private readonly credential: string, private readonly access: CodexManagerAccess, private readonly lifecycle?: CodexHostLifecycle, private readonly input?: DesktopHostInput, dataDir?: string) {
    identifier(id);
    this.#dataDir = dataDir;
    if (!/^[a-f0-9]{64}$/.test(credential)) throw new ConnectorError("invalid_credential", "A dedicated private connector credential is required.");
    this.#timer = setInterval(() => this.#prune(), 30_000);
    this.#timer.unref();
  }

  async handle(request: Request): Promise<Response | undefined> {
    const path = new URL(request.url).pathname;
    if (!path.startsWith(`${codexRoute}/`)) return;
    try {
      if (this.#closed) throw new ConnectorError("host_closed", "The native host bridge is stopping.", 503);
      if (request.headers.has("origin")) throw new ConnectorError("browser_denied", "This endpoint accepts the host connector only.", 403);
      if (request.method !== "POST") throw new ConnectorError("method_denied", "Use the connector protocol.", 405);
      const token = request.headers.get("authorization")?.replace(/^Bearer /, "");
      if (path === `${codexRoute}/connect`) {
        if (!sameSecret(token, this.credential)) throw new ConnectorError("unauthorized", "Native connector authentication failed.", 401);
        const body = await bodyObject(request); onlyKeys(body, ["protocol", "instanceId", "desktop", "helper"]);
        if (body.protocol !== connectorProtocol) throw new ConnectorError("protocol_mismatch", "The native connector and service versions differ.", 409);
        const instanceId = identifier(body.instanceId);
        const helper = body.helper === undefined ? undefined : parseBridgeEndpoint(body.helper);
        if (helper && body.desktop === undefined) throw new ConnectorError("desktop_owner_required", "A native bridge requires its qualified Desktop owner.", 403);
        await this.lifecycle?.connected(body.desktop);
        if (this.#closed || request.signal.aborted) throw new ConnectorError("host_closed", "The native host bridge is stopping.", 503);
        this.#prune();
        // A retry of an unacknowledged connect reuses its transport identity.
        let connection = [...this.#connections.values()].find((item) => item.instanceId === instanceId);
        if (connection && (JSON.stringify(connection.desktop) !== JSON.stringify(body.desktop) || JSON.stringify(connection.helper) !== JSON.stringify(helper))) throw new ConnectorError("desktop_owner_changed", "A connector cannot replace its native owner while reconnecting.", 409);
        if (!connection) {
          if (this.#connections.size >= 256) throw new ConnectorError("host_capacity", "Native connector capacity reached.", 503);
          connection = { token: randomBytes(32).toString("hex"), instanceId, lastSeen: Date.now(), bindings: new Map(), desktop: body.desktop, helper };
          this.#connections.set(connection.token, connection);
        }
        connection.lastSeen = Date.now();
        if (helper) { this.lifecycle?.ready?.(body.desktop); this.input?.restored?.(); }
        return privateJson({ protocol: connectorProtocol, hostId: this.id, session: connection.token });
      }
      const connection = token ? this.#connections.get(token) : undefined;
      if (!connection) throw new ConnectorError("unauthorized", "Native connector session expired.", 401);
      connection.lastSeen = Date.now();
      if (path === `${codexRoute}/heartbeat`) {
        onlyKeys(await bodyObject(request), []);
        this.lifecycle?.ready?.(connection.desktop);
        return privateJson({ connected: true });
      }
      if (path === `${codexRoute}/invoke`) {
        const body = await bodyObject(request); onlyKeys(body, ["origin", "operation", "arguments"]);
        const invocation = parseInvocation(body.origin), operation = identifier(body.operation);
        this.#remember(invocation);
        if (isEventOperation(operation)) {
          if (!this.access.events) throw new ConnectorError("event_unavailable", "This native host does not admit machine waits.", 403);
          await this.lifecycle?.admitted?.(connection.desktop);
          if (this.#closed || request.signal.aborted || this.#connections.get(connection.token) !== connection) throw new ConnectorError("host_closed", "The native event connection ended.", 503);
          this.lifecycle?.ready?.(connection.desktop);
          const result = await invokeEvent(this.access.events(invocation), operation, body.arguments, request.signal);
          if (this.#closed || this.#connections.get(connection.token) !== connection) throw new ConnectorError("host_closed", "The native event connection ended.", 503);
          this.input?.restored?.();
          return privateJson(result);
        }
        const binding = this.access.binding(invocation.threadId);
        if (!binding || binding.origin.hostId !== this.id) throw new ConnectorError("origin_denied", "This native task is not a registered manager. Report to your manager.", 403);
        const epoch = ownerEpoch(binding);
        const previous = connection.bindings.get(invocation.threadId);
        if (previous && previous !== epoch) throw new ConnectorError("owner_changed", "This connector's manager assignment changed. Reconnect deliberately.", 409);
        await this.lifecycle?.admitted?.(connection.desktop);
        const current = this.access.binding(invocation.threadId);
        if (this.#closed || request.signal.aborted || !current || ownerEpoch(current) !== epoch) throw new ConnectorError("owner_changed", "The manager assignment changed before this invocation.", 409);
        this.lifecycle?.ready?.(connection.desktop);
        if (this.#connections.get(connection.token) !== connection) throw new ConnectorError("unauthorized", "The native connector session ended before this invocation.", 401);
        connection.bindings.set(invocation.threadId, epoch);
        if (!previous) this.input?.restored?.();
        const port = this.access.manager({ ...binding.origin, turnId: invocation.turnId, callId: invocation.callId });
        return privateJson(invokeManager(port, identifier(body.operation), body.arguments, invocation));
      }
      if (path === `${codexRoute}/poll`) {
        onlyKeys(await bodyObject(request), []);
        if (connection.poll) throw new ConnectorError("poll_conflict", "Only one receive operation is allowed per connector.", 409);
        this.lifecycle?.ready?.(connection.desktop);
        // Compatibility for already-loaded older connectors. They may finish
        // their ordinary long poll, but only the guarded helper sends input.
        return await new Promise<Response>((resolve) => {
          const finish = (response: Response) => { clearTimeout(timer); request.signal.removeEventListener("abort", abort); if (connection.poll === finish) connection.poll = undefined; resolve(response); };
          const abort = () => finish(new Response(null, { status: 204 }));
          const timer = setTimeout(() => finish(new Response(null, { status: 204 })), 20_000); timer.unref();
          connection.poll = finish;
          request.signal.addEventListener("abort", abort, { once: true });
          if (request.signal.aborted) abort();
        });
      }
      if (path === `${codexRoute}/result`) {
        const body = await bodyObject(request); onlyKeys(body, ["attemptId", "result"]);
        identifier(body.attemptId);
        throw new ConnectorError("attempt_expired", "This delivery attempt has ended. Its outcome remains uncertain.", 409);
      }
      if (path === `${codexRoute}/disconnect`) {
        onlyKeys(await bodyObject(request), []); this.#drop(connection); return privateJson({ disconnected: true });
      }
      throw new ConnectorError("not_found", "Unknown native connector operation.", 404);
    } catch (error) {
      const value = error as { code?: unknown; message?: unknown; status?: unknown };
      const known = error instanceof ConnectorError || (error instanceof Error && error.name === "SeekerError");
      return privateJson({ error: known ? value.code : "connector_error", message: known ? value.message : "Native connector request failed." }, { status: known && typeof value.status === "number" ? value.status : 400 });
    }
  }

  /** The latest admitted invocation of a task: a turn the host knows that task has. */
  lastInvocation(threadId: string): NativeInvocation | undefined { return this.#invocations.get(threadId); }

  async nativeSend(dataDir: string, origin: NativeInvocation, args: NativeSendArguments, signal: AbortSignal, current: () => boolean = () => true): Promise<NativeSendOutcome> {
    this.#dataDir = dataDir;
    return this.#bridge((endpoint) => nativeSendBridge(endpoint, dataDir, origin, args, signal, current), signal);
  }

  #qualified(connection: Connection): boolean {
    if (!connection.helper || !connection.desktop) return false;
    try { this.lifecycle?.ready?.(connection.desktop); return true; } catch { return false; }
  }

  /** Observe the same eligible connectors without pruning, connecting or sending. */
  transportStatus(): "connected" | "disconnected" {
    if (this.#closed || !this.#dataDir) return "disconnected";
    const now = Date.now();
    for (const connection of this.#connections.values()) {
      if (connection.helper?.protocol !== bridgeProtocol || expired(connection, now) || !this.#qualified(connection)) continue;
      try {
        checkedBridgeEndpoint(connection.helper, this.#dataDir);
        return "connected";
      } catch { /* A different connector may still serve this profile. */ }
    }
    return "disconnected";
  }

  /** Runs one bridge operation on the most recently seen current connector; a connector from an earlier release is never used. */
  async #bridge<T>(operation: (endpoint: BridgeEndpoint, dataDir: string) => Promise<T>, signal: AbortSignal): Promise<T> {
    if (this.#closed || signal.aborted) throw new ConnectorError("host_closed", "The native connection ended.", 503);
    if (!this.#dataDir) throw new ConnectorError("desktop_connector_unavailable", "Restore the qualified Desktop MCP connector; saved results and replies remain pending.", 503);
    this.#prune();
    const qualified = [...this.#connections.values()].filter((connection) => this.#qualified(connection)).sort((first, second) => second.lastSeen - first.lastSeen);
    const candidates = qualified.filter((connection) => connection.helper!.protocol === bridgeProtocol);
    // A profile can have multiple native MCP clients; each reaches the same Desktop tools.
    for (const connection of candidates) {
      signal.throwIfAborted();
      try { return await operation(connection.helper!, this.#dataDir); }
      catch (error) {
        if (!(error instanceof ConnectorError) || error.code !== "desktop_connector_unavailable") throw error;
        this.#drop(connection);
      }
    }
    if (qualified.length) throw new ConnectorError("desktop_connector_outdated", "Reload the Seeker MCP server in Desktop; the loaded connector predates native sending and saved results and replies remain pending.", 503);
    throw new ConnectorError("desktop_connector_unavailable", "Restore the qualified Desktop MCP connector; saved results and replies remain pending.", 503);
  }

  /** A watched task's latest turn, read through a current connector and stamped with the watching task. */
  async threadState(reader: ThreadReader, threadId: string, signal: AbortSignal): Promise<ThreadState> {
    if (reader.hostId !== this.id) throw new ConnectorError("origin_denied", "This host does not serve that task.", 403);
    const turnId = reader.turnId ?? this.#invocations.get(reader.taskId)?.turnId;
    if (!turnId) throw new ConnectorError("desktop_owner_turn_unknown", "The watching task has no recorded turn to stamp the read with.", 503);
    return this.#bridge((endpoint, dataDir) => threadStateBridge(endpoint, dataDir, { threadId: reader.taskId, turnId, callId: randomUUID() }, threadId, signal), signal);
  }

  async deliver(binding: NativeReturnTarget, envelope: NativeEnvelope, signal: AbortSignal): Promise<DeliveryResult> {
    if (this.#closed || signal.aborted || !this.input) return { status: "retry", retryAfterMs: 1_000, code: "host_unavailable" };
    return this.input.deliver(binding, envelope, signal);
  }

  async close(): Promise<void> {
    this.#closed = true; clearInterval(this.#timer);
    for (const connection of this.#connections.values()) this.#drop(connection);
    await this.input?.close();
  }
  #remember(invocation: NativeInvocation): void {
    this.#invocations.delete(invocation.threadId); this.#invocations.set(invocation.threadId, invocation);
    if (this.#invocations.size > 1024) this.#invocations.delete(this.#invocations.keys().next().value!);
  }
  #drop(connection: Connection): void {
    connection.poll?.(new Response(null, { status: 204 }));
    this.#connections.delete(connection.token);
  }
  #prune(): void {
    const now = Date.now();
    for (const connection of this.#connections.values()) if (expired(connection, now)) this.#drop(connection);
  }
}

function ownerEpoch(binding: ManagerBinding): string {
  const value = binding.origin;
  return JSON.stringify([value.hostId, value.managerId, value.assignmentId, value.generation]);
}
function sameSecret(input: string | undefined, expected: string): boolean {
  return typeof input === "string" && input.length === expected.length && timingSafeEqual(Buffer.from(input), Buffer.from(expected));
}
async function bodyObject(request: Request): Promise<Record<string, unknown>> {
  const reader = request.body?.getReader();
  if (!reader) throw new ConnectorError("invalid_input", "A connector message is required.");
  const chunks: Uint8Array[] = []; let size = 0;
  try {
    for (;;) {
      const next = await reader.read(); if (next.done) break;
      size += next.value.byteLength;
      if (size > maxWireBytes) { await reader.cancel(); throw new ConnectorError("too_large", "The connector message is too large.", 413); }
      chunks.push(next.value);
    }
    return record(JSON.parse(Buffer.concat(chunks).toString("utf8")));
  } finally { reader.releaseLock(); }
}

function privateJson(value: unknown, init: ResponseInit = {}): Response {
  return Response.json(value, { ...init, headers: { "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff", ...init.headers } });
}
