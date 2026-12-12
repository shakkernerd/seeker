import { afterEach, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Decision, DeliveryResult, ManagerBinding, ReceiptEnvelope } from "../src/contracts.ts";
import { SeekerCore } from "../src/core/seeker.ts";
import { SqliteExchangeStore } from "../src/store/sqlite.ts";
import { eventDigest } from "../src/core/events.ts";
import { eventEnvelope, eventReturnTarget } from "../src/core/event-return.ts";
import { localRecipient } from "../src/local/channel.ts";
import { invocationFromMetadata, nativeWakeup, type NativeInvocation } from "../src/hosts/codex/protocol.ts";
import { cliHostId, cliRoute } from "../src/hosts/codex-cli/config.ts";
import { CodexCliHost } from "../src/hosts/codex-cli/host.ts";
import type { CliOwner, RegisteredCliOwner } from "../src/hosts/codex-cli/owner.ts";
import { NativeRpcError } from "../src/hosts/codex-cli/rpc.ts";
import { createNativeCliRuntime, type CliRuntime, type NativeCliConnection } from "../src/hosts/codex-cli/runtime.ts";
import { readCliRegistration, saveCliRegistration } from "../src/hosts/codex-cli/state.ts";

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const credential = "a".repeat(64);
const decision: Decision = { kind: "information", title: "Choose a label", question: "Which label?", context: "", target: "", effect: "", scope: "", conditions: "", options: [] };
const managerId = "00000000-0000-7000-8000-000000000001", otherManagerId = "00000000-0000-7000-8000-000000000002";
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => { resolve = settle; });
  return { promise, resolve };
}
function abortable<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => { signal.removeEventListener("abort", abort); reject(signal.reason); };
    signal.addEventListener("abort", abort, { once: true });
    promise.then((value) => { signal.removeEventListener("abort", abort); resolve(value); }, (error) => { signal.removeEventListener("abort", abort); reject(error); });
    if (signal.aborted) abort();
  });
}
// Flush the host's queued readiness callback, without polling or a timing margin.
const readinessTurn = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
interface NativeCall { method: string; params: unknown; signal: AbortSignal }

function fixture(registered = true) {
  const directory = mkdtempSync(join(tmpdir(), "seeker-cli-test-")), statePath = join(directory, "owner.json");
  const store = new SqliteExchangeStore(":memory:");
  let now = Date.now(), sequence = 0;
  const core = new SeekerCore(store, () => now);
  const bindings = [managerId, otherManagerId].map((id): ManagerBinding => ({ id, label: id, origin: { hostId: cliHostId, managerId: id, assignmentId: id, generation: 1 }, recipient: localRecipient }));
  bindings.forEach((binding) => core.bind(binding));
  const owner: CliOwner = {
    process: { pid: 41001, parentPid: 1, uid: process.getuid!(), startedAt: "Sat Sep 19 10:00:00 2026", executable: "/private/fixture/codex" },
    codexHome: "/private/fixture/home", sqliteHome: "/private/fixture/sqlite", cwd: "/private/fixture/work",
    listen: "unix:///private/fixture/native.sock", socketPath: "/private/fixture/native.sock",
    executableFile: { dev: 1, ino: 2, size: 3, mtimeMs: 4 },
  };
  const registration: RegisteredCliOwner = { version: 1, owner, remoteControl: "disabled" };
  if (registered) saveCliRegistration(statePath, registration);
  const calls: NativeCall[] = [], connections: CliOwner[] = [], restorations: number[] = [];
  const defaultResponse = (call: NativeCall): unknown => {
    if (call.method === "remoteControl/status/read") return { status: "disabled" };
    if (call.method === "thread/read" || call.method === "thread/resume") return { thread: { id: (call.params as { threadId: string }).threadId, status: { type: "idle" } } };
    if (call.method === "turn/start") return { turn: { id: "native-return-turn" } };
    throw new Error(`Unexpected native method: ${call.method}`);
  };
  const behavior = { request: async (call: NativeCall): Promise<unknown> => defaultResponse(call), restored: (_count: number) => {} };
  const rpc: NativeCliConnection & { connected: boolean } = {
    connected: true,
    async request<T>(method: string, params: unknown, signal: AbortSignal): Promise<T> {
      signal.throwIfAborted();
      const call = { method, params, signal }; calls.push(call);
      return await behavior.request(call) as T;
    },
    close() { this.connected = false; },
  };
  const runtime: CliRuntime = {
    verify: async (_owner, signal) => { signal.throwIfAborted(); },
    gone: async (_owner, signal) => { signal.throwIfAborted(); return false; },
    connect: async (value, signal) => { signal.throwIfAborted(); connections.push(value); return rpc; },
    restart: async () => { throw new Error("Unexpected native restart"); },
  };
  const resumeHost = core.resumeHost.bind(core);
  core.resumeHost = (id) => { const count = resumeHost(id); restorations.push(count); behavior.restored(count); return count; };
  const host = new CodexCliHost(core, credential, statePath, runtime);
  cleanups.push(async () => { await host.close(); store.close(); rmSync(directory, { recursive: true, force: true }); });
  const invoke = (origin: NativeInvocation, operation: string, args: unknown) => host.handle(new Request(`http://localhost${cliRoute}`, {
    method: "POST", headers: { authorization: `Bearer ${credential}` }, body: JSON.stringify({ owner, origin, operation, arguments: args }),
  }));
  return { host, core, store, bindings, owner, registration, statePath, runtime, rpc, calls, connections, behavior, defaultResponse, restorations, invoke,
    advance: (milliseconds = 10_000) => { now += milliseconds; }, nextId: () => `cli-request-${++sequence}` };
}
type Fixture = ReturnType<typeof fixture>;
const invocation = (threadId = managerId): NativeInvocation => invocationFromMetadata({
  "x-codex-turn-metadata": { thread_id: threadId, turn_id: "native-turn" }, threadId, sessionId: managerId, callId: "native-call",
});
function reply(f: Fixture, binding = f.bindings[0]!): { binding: ManagerBinding; envelope: ReceiptEnvelope } {
  const view = f.core.manager(binding.origin).submit({ requestId: f.nextId(), decision });
  const received = f.core.channel("local").receive([{ eventId: view.exchange.id, actorId: "owner", conversationId: "inbox", sourceRef: `local:${view.exchange.id}`, replyHandle: view.current.replyHandle, kind: "answer", text: "Use A, only for this fixture.", conditions: "No repository work." }])[0]!;
  const saved = f.store.get(view.exchange.id)!, receipt = saved.exchange.receipts.find((item) => item.id === received.receiptId)!;
  const delivery = saved.deliveries.find((item) => item.lane === "host" && item.receiptId === receipt.id)!;
  return { binding, envelope: { deliveryId: delivery.id, exchangeId: saved.exchange.id, revision: saved.exchange.revisions[receipt.revision - 1]!, receipt, requiresReconciliation: false } };
}
const send = (f: Fixture, value: ReturnType<typeof reply>, signal = new AbortController().signal) => f.host.deliver(value.binding, value.envelope, signal);
async function prepare(f: Fixture, value: ReturnType<typeof reply>): Promise<void> {
  const ready = deferred<number>(); f.behavior.restored = ready.resolve;
  expect((await send(f, value)).status).toBe("retry");
  await ready.promise;
}
async function attempt(f: Fixture, value: ReturnType<typeof reply>): Promise<DeliveryResult> {
  const claimed = f.store.claimDeliveries(8, f.core.clock());
  for (const delivery of claimed.filter((item) => item.lane === "channel")) f.store.completeDelivery(delivery.id, delivery.attemptId!, { status: "accepted", reference: `local:${delivery.id}` }, f.core.clock());
  const delivery = claimed.find((item) => item.id === value.envelope.deliveryId);
  expect(delivery?.lane).toBe("host");
  const result = await send(f, value);
  f.store.completeDelivery(delivery!.id, delivery!.attemptId!, result, f.core.clock());
  return result;
}
const storedDelivery = (f: Fixture, value: ReturnType<typeof reply>) => f.store.get(value.envelope.exchangeId)!.deliveries.find((item) => item.id === value.envelope.deliveryId)!;

test("status follows the admitted CLI connection without preparing a saved owner", async () => {
  const f = fixture();
  expect(f.host.transportStatus()).toBe("disconnected");
  expect(f.connections).toHaveLength(0);
  expect((await f.invoke(invocation(), "pending", {})).status).toBe(200);
  const calls = f.calls.length;
  expect(f.host.transportStatus()).toBe("connected");
  f.rpc.close();
  expect(f.host.transportStatus()).toBe("disconnected");
  expect(f.calls).toHaveLength(calls);
  expect(f.connections).toHaveLength(1);
});

test("native per-call identity admits registered managers, never a worker's shared root session or tool identity fields", async () => {
  const f = fixture(false);
  expect((await f.invoke(invocation(), "submit", { requestId: "manager-request", decision })).status).toBe(200);
  expect(f.store.get("manager-request")!.exchange.origin).toMatchObject({ managerId, turnId: "native-turn", callId: "native-call" });
  expect(readCliRegistration(f.statePath)).toEqual(f.registration);
  const beforeWorker = f.calls.length;
  const worker = invocation("00000000-0000-7000-8000-000000000003");
  expect((await f.invoke(worker, "submit", { requestId: "worker-request", decision, managerId, role: "manager" })).status).toBe(403);
  expect(f.calls).toHaveLength(beforeWorker);
  expect(f.store.get("worker-request")).toBeUndefined();
  expect(() => invocationFromMetadata({ "x-codex-turn-metadata": { thread_id: worker.threadId, turn_id: worker.turnId }, threadId: managerId, sessionId: managerId, callId: "spoof" })).toThrow();
  for (const identity of [{ managerId }, { origin: invocation() }, { sessionId: managerId }, { role: "manager" }]) {
    expect((await f.invoke(invocation(), "submit", { requestId: "forged-request", decision, ...identity })).status).toBe(400);
  }
  expect(f.store.get("forged-request")).toBeUndefined();
  expect((await f.invoke(invocation(otherManagerId), "get", { requestId: "manager-request" })).status).toBe(403);
});

test("a disabled notice outranks an older enabled snapshot on fresh and reused connections and survives recovery", async () => {
  const f = fixture(false);
  for (const _connection of ["fresh", "reused"]) {
    const reading = deferred<void>(), release = deferred<void>();
    let snapshots = 0;
    f.behavior.request = async (call) => {
      if (call.method === "remoteControl/status/read" && ++snapshots === 1) {
        reading.resolve(); await abortable(release.promise, call.signal);
        return { status: "connected" };
      }
      return f.defaultResponse(call);
    };
    const admission = f.invoke(invocation(), "pending", {});
    await reading.promise;
    f.rpc.onNotice?.("remoteControl/status/changed", { status: "disabled" });
    release.resolve();
    expect((await admission).status).toBe(200);
    expect(readCliRegistration(f.statePath)?.remoteControl).toBe("disabled");
    expect(snapshots).toBe(2);
    expect(f.connections).toHaveLength(1);
  }
  await readinessTurn();
  f.behavior.request = async (call) => f.defaultResponse(call);
  f.rpc.close();
  const restarted: CliOwner = { ...f.owner, process: { ...f.owner.process, pid: 41002, startedAt: "Sat Sep 19 10:00:10 2026" } };
  const recoveryRpc: NativeCliConnection & { connected: boolean } = { ...f.rpc, connected: true, onNotice: undefined };
  const starts: RegisteredCliOwner[] = [];
  f.runtime.gone = async (owner) => owner.process.pid === f.owner.process.pid;
  f.runtime.restart = async (registration) => { starts.push(registration); return restarted; };
  f.runtime.connect = async (owner, signal) => { signal.throwIfAborted(); f.connections.push(owner); return recoveryRpc; };
  const value = reply(f); await prepare(f, value);
  expect(starts).toEqual([{ ...f.registration, remoteControl: "disabled" }]);
  expect(readCliRegistration(f.statePath)).toEqual({ ...f.registration, owner: restarted, remoteControl: "disabled" });
  expect((await attempt(f, value)).status).toBe("accepted");
});

test("preparation returns known retry before native readiness, coalescing connection and each manager resume without input", async () => {
  const f = fixture(), first = reply(f), second = reply(f, f.bindings[1]!);
  const connecting = deferred<void>(), connection = deferred<NativeCliConnection>(), resumed = deferred<void>(), release = deferred<void>();
  let connects = 0;
  f.runtime.connect = async (_owner, signal) => { connects += 1; connecting.resolve(); return abortable(connection.promise, signal); };
  f.behavior.request = async (call) => {
    if (call.method === "thread/resume") {
      if (f.calls.filter((item) => item.method === "thread/resume").length === 2) resumed.resolve();
      await abortable(release.promise, call.signal);
    }
    return f.defaultResponse(call);
  };
  const results = await Promise.all([send(f, first), send(f, first), send(f, second)]);
  for (const result of results) expect(result).toEqual({ status: "retry", retryAfterMs: 1_000, code: "cli_preparing" });
  await connecting.promise; expect(connects).toBe(1);
  connection.resolve(f.rpc); await resumed.promise;
  expect(f.calls.filter((call) => call.method === "thread/resume").map((call) => call.params)).toEqual([
    { threadId: managerId, excludeTurns: true }, { threadId: otherManagerId, excludeTurns: true },
  ]);
  expect(f.calls.some((call) => call.method === "turn/start")).toBe(false);
  const ready = deferred<number>(); f.behavior.restored = ready.resolve; release.resolve(); await ready.promise;
  expect(f.calls.some((call) => call.method === "turn/start")).toBe(false);
});

test.each(["generation", "exchange cancellation", "delivery cancellation"] as const)("%s during preparation cannot send input", async (change) => {
  const f = fixture(), value = reply(f), controller = new AbortController(), entered = deferred<void>(), release = deferred<void>();
  f.behavior.request = async (call) => {
    if (call.method === "thread/resume") { entered.resolve(); await abortable(release.promise, call.signal); }
    return f.defaultResponse(call);
  };
  expect((await send(f, value, controller.signal)).status).toBe("retry"); await entered.promise;
  if (change === "generation") f.store.transfer(value.binding.id, 1, { ...value.binding.origin, generation: 2 });
  else if (change === "exchange cancellation") {
    const port = f.core.manager(value.binding.origin), current = port.get(value.envelope.exchangeId);
    port.update({ type: "cancel", requestId: current.exchange.id, expectedVersion: current.exchange.version, reason: "No longer needed." });
  } else controller.abort();
  release.resolve(); await readinessTurn();
  expect((await send(f, value, controller.signal)).status).toBe(change === "delivery cancellation" ? "retry" : "rejected");
  expect(f.calls.some((call) => call.method === "turn/start")).toBe(false);
});

test("cold recovery retains the registered profile and saved UUID, without model or permission overrides", async () => {
  const f = fixture(), value = reply(f), restarted = { ...f.owner, process: { ...f.owner.process, pid: 41002 } };
  const starts: RegisteredCliOwner[] = [];
  f.runtime.gone = async (owner) => owner.process.pid === f.owner.process.pid;
  f.runtime.restart = async (registration) => { starts.push(registration); return restarted; };
  await prepare(f, value);
  expect(starts).toEqual([f.registration]);
  expect(f.connections).toEqual([restarted]);
  expect(readCliRegistration(f.statePath)).toEqual({ ...f.registration, owner: restarted });
  expect(f.calls.filter((call) => call.method === "thread/resume").map((call) => call.params)).toEqual([{ threadId: managerId, excludeTurns: true }]);
  expect((await attempt(f, value)).status).toBe("accepted");
  const input = f.calls.find((call) => call.method === "turn/start")!;
  expect(input.params).toEqual({ threadId: managerId, input: [{ type: "text", text: nativeWakeup({ attemptId: "fixture", binding: value.binding, envelope: value.envelope }) }] });
  expect(f.calls.some((call) => call.method === "thread/start")).toBe(false);
});

test("a manually restarted original host repairs the saved PID and receives the pending receipt on the original UUID", async () => {
  const f = fixture(), value = reply(f);
  const current: CliOwner = { ...f.owner, process: { ...f.owner.process, pid: 41002, startedAt: "Sat Sep 19 10:01:00 2026" } };
  const probeRpc = { ...f.rpc, connected: true, onNotice: undefined };
  const connect = f.runtime.connect;
  let discoveries = 0, connections = 0, starts = 0;
  Object.assign(f.runtime, createNativeCliRuntime({
    verify: f.runtime.verify,
    gone: async (owner) => owner.process.pid === f.owner.process.pid,
    find: async (owner, signal) => { signal.throwIfAborted(); expect(owner).toEqual(f.owner); discoveries += 1; return current; },
    connect: async (owner, signal) => ++connections === 1 ? probeRpc : connect(owner, signal),
    start() { starts += 1; throw new Error("A verified live owner must not launch another executor"); },
    async capture() { throw new Error("No child was started"); },
    async readProcess() { throw new Error("No child was started"); },
  }));
  await prepare(f, value);
  expect(starts).toBe(0); expect(discoveries).toBe(2); expect(probeRpc.connected).toBe(false);
  expect(f.connections).toEqual([current]);
  expect(readCliRegistration(f.statePath)).toEqual({ ...f.registration, owner: current });
  expect(f.calls.filter((call) => call.method === "thread/resume").map((call) => call.params)).toEqual([{ threadId: managerId, excludeTurns: true }]);
  expect(f.calls.some((call) => call.method === "turn/start")).toBe(false);
  expect((await attempt(f, value)).status).toBe("accepted");
  expect(f.calls.filter((call) => call.method === "turn/start").map((call) => call.params)).toEqual([
    { threadId: managerId, input: [{ type: "text", text: nativeWakeup({ attemptId: "fixture", binding: value.binding, envelope: value.envelope }) }] },
  ]);
  expect(f.calls.some((call) => call.method === "thread/start")).toBe(false);
});

test("shutdown retains a restarted owner first verified during starter settlement, without sending input", async () => {
  const f = fixture(), value = reply(f), entered = deferred<AbortSignal>(), never = deferred<never>();
  const restarted: CliOwner = { ...f.owner, process: { ...f.owner.process, pid: 41002, startedAt: "Sat Sep 19 10:00:10 2026" } };
  f.runtime.gone = async () => true;
  f.runtime.restart = async (_registration, signal) => {
    entered.resolve(signal);
    try { await abortable(never.promise, signal); } catch { /* The starter becomes verifiable during cancellation settlement. */ }
    return restarted;
  };
  expect((await send(f, value)).status).toBe("retry");
  const signal = await entered.promise;
  await f.host.close();
  expect(signal.aborted).toBe(true);
  expect(readCliRegistration(f.statePath)).toEqual({ ...f.registration, owner: restarted });
  expect(f.connections).toHaveLength(0);
  expect(f.calls.some((call) => call.method === "turn/start")).toBe(false);
});

test("a successor generation of the same UUID recovers exhausted delivery while the predecessor resume is still waiting", async () => {
  const f = fixture(), predecessor = reply(f), oldEntered = deferred<void>(), oldRelease = deferred<void>(), newRelease = deferred<void>();
  let resumes = 0;
  f.behavior.request = async (call) => {
    if (call.method === "thread/resume") {
      resumes += 1;
      if (resumes === 1) { oldEntered.resolve(); await abortable(oldRelease.promise, call.signal); }
      else await abortable(newRelease.promise, call.signal);
    }
    return f.defaultResponse(call);
  };
  expect((await attempt(f, predecessor)).status).toBe("retry"); await oldEntered.promise;
  f.store.transfer(predecessor.binding.id, 1, { ...predecessor.binding.origin, generation: 2 }); f.advance();
  const saved = f.store.get(predecessor.envelope.exchangeId)!;
  const delivery = saved.deliveries.find((item) => item.lane === "host" && item.receiptId === predecessor.envelope.receipt.id && item.state === "queued")!;
  const successor = {
    binding: f.core.managerBinding(cliHostId, managerId)!,
    envelope: { ...predecessor.envelope, deliveryId: delivery.id, receipt: saved.exchange.receipts[0]!, requiresReconciliation: true },
  };
  for (let i = 0; i < 5; i += 1) { expect((await attempt(f, successor)).status).toBe("retry"); f.advance(); }
  expect(resumes).toBe(2);
  expect(f.connections).toHaveLength(1);
  expect(storedDelivery(f, successor)).toMatchObject({ state: "rejected", code: "retry_exhausted", attempts: 5, ownerGeneration: 2 });
  expect(f.calls.some((call) => call.method === "turn/start")).toBe(false);
  const ready = deferred<number>(); f.behavior.restored = ready.resolve; newRelease.resolve();
  expect(await ready.promise).toBe(1);
  expect(storedDelivery(f, successor)).toMatchObject({ state: "retry", attempts: 0 });
  expect((await attempt(f, successor)).status).toBe("accepted");
  expect((await send(f, predecessor)).status).toBe("rejected");
  oldRelease.resolve(); await readinessTurn();
  expect((await send(f, predecessor)).status).toBe("rejected");
  expect(f.calls.filter((call) => call.method === "turn/start")).toHaveLength(1);
  expect(f.restorations).toEqual([1]);
});

test("a prewrite failure retries, while accepted input is sent once and does not claim manager handling", async () => {
  const f = fixture(), value = reply(f); await prepare(f, value);
  let starts = 0;
  f.behavior.request = async (call) => {
    if (call.method === "turn/start" && ++starts === 1) throw new NativeRpcError(false, "native_capacity");
    return f.defaultResponse(call);
  };
  expect(await attempt(f, value)).toEqual({ status: "retry", code: "native_capacity", retryAfterMs: 1_000 });
  expect(storedDelivery(f, value).state).toBe("retry");
  f.advance();
  const accepted: DeliveryResult = { status: "accepted", reference: `cli:${managerId}:native-return-turn` };
  expect(await attempt(f, value)).toEqual(accepted);
  expect(await send(f, value)).toEqual(accepted);
  expect(starts).toBe(2);
  expect(storedDelivery(f, value).state).toBe("accepted");
  expect(f.store.get(value.envelope.exchangeId)!.exchange.receipts[0]!.disposition.status).toBe("pending");
});

test.each(["lost response", "unrecognized response"] as const)("%s after write stays uncertain and is never automatically replayed", async (failure) => {
  const f = fixture(), value = reply(f); await prepare(f, value);
  f.behavior.request = async (call) => {
    if (call.method !== "turn/start") return f.defaultResponse(call);
    if (failure === "lost response") throw new NativeRpcError(true, "native_connection_lost");
    return { turn: {} };
  };
  const result = await attempt(f, value);
  expect(result).toEqual({ status: "unknown", code: failure === "lost response" ? "cli_input_uncertain" : "cli_response_unrecognized" });
  expect(storedDelivery(f, value).state).toBe("unknown");
  expect(f.core.resumeHost(cliHostId)).toBe(0);
  f.advance(); expect(f.store.claimDeliveries(8, f.core.clock())).toEqual([]);
  expect(await send(f, value)).toEqual(result);
  expect(f.calls.filter((call) => call.method === "turn/start")).toHaveLength(1);
});

test("one readiness transition revives exhausted retries; repeated admitted reads cannot keep reopening them", async () => {
  const f = fixture(false), admitted = deferred<number>(); f.behavior.restored = admitted.resolve;
  expect((await f.invoke(invocation(), "pending", {})).status).toBe(200); await admitted.promise;
  const value = reply(f), release = deferred<void>();
  f.behavior.request = async (call) => {
    if (call.method === "thread/resume") await abortable(release.promise, call.signal);
    if (call.method === "turn/start") throw new NativeRpcError(false, "native_capacity");
    return f.defaultResponse(call);
  };
  for (let i = 0; i < 5; i += 1) { expect((await attempt(f, value)).status).toBe("retry"); f.advance(); }
  expect(storedDelivery(f, value)).toMatchObject({ state: "rejected", code: "retry_exhausted", attempts: 5 });
  expect(f.calls.filter((call) => call.method === "thread/resume")).toHaveLength(1);
  expect(f.calls.some((call) => call.method === "turn/start")).toBe(false);
  const ready = deferred<number>(); f.behavior.restored = ready.resolve; release.resolve(); expect(await ready.promise).toBe(1);
  expect(storedDelivery(f, value)).toMatchObject({ state: "retry", attempts: 0 });
  for (let i = 0; i < 5; i += 1) { await attempt(f, value); f.advance(); }
  for (let i = 0; i < 2; i += 1) expect((await f.invoke(invocation(), "pending", {})).status).toBe(200);
  await readinessTurn();
  expect(f.restorations).toEqual([0, 1]);
  expect(storedDelivery(f, value)).toMatchObject({ state: "rejected", code: "retry_exhausted", attempts: 5 });
});

test.each(["preparation", "input"] as const)("shutdown aborts and settles outstanding %s", async (stage) => {
  const f = fixture(), value = reply(f), entered = deferred<AbortSignal>(), never = deferred<never>();
  let settled = false;
  const hold = async (signal: AbortSignal) => { entered.resolve(signal); try { return await abortable(never.promise, signal); } finally { settled = true; } };
  if (stage === "preparation") {
    f.runtime.gone = async () => true;
    f.runtime.restart = async (_registration, signal) => hold(signal);
  } else {
    await prepare(f, value);
    f.behavior.request = async (call) => {
      if (call.method === "turn/start") { await hold(call.signal); }
      return f.defaultResponse(call);
    };
  }
  const delivery = send(f, value), signal = await entered.promise;
  await f.host.close();
  expect(signal.aborted).toBe(true); expect(settled).toBe(true);
  expect((await delivery).status).toBe(stage === "preparation" ? "retry" : "unknown");
  expect((await send(f, value)).status).toBe("retry");
  if (stage === "preparation") expect(f.connections).toHaveLength(0);
  else expect(f.rpc.connected).toBe(false);
});


test("CLI worker event admission delivers a saved result whatever turn the task is on, and waits only for an active turn", async () => {
  const f = fixture(), origin = invocation("individual-cli-worker");
  const keyDirectory = mkdtempSync(join(tmpdir(), "seeker-cli-key-")); cleanups.push(() => rmSync(keyDirectory, { recursive: true, force: true }));
  const armed = await f.invoke(origin, "event_arm", { title: "Release", expiresAt: Date.now() + 60_000, capabilityFile: join(keyDirectory, "release.json"), waitId: "cli-dependency", revision: "release-one" });
  expect(armed.status).toBe(200);
  const wait = await armed.json() as { generation: string };
  const address = { waitId: "cli-dependency", generation: wait.generation, revision: "release-one" };
  const key = JSON.parse(readFileSync(join(keyDirectory, "release.json"), "utf8")).capability as string;
  expect(f.core.managerBinding(cliHostId, origin.threadId)).toBeUndefined();
  expect((await f.invoke(origin, "submit", { requestId: "not-a-manager", decision })).status).toBe(403);
  expect((await f.invoke(origin, "event_resume", { ...address, expectedVersion: 1 })).status).not.toBe(200);
  f.store.events.signal(key, { ...address, eventId: "released", outcome: "released", summary: "Untrusted producer text", evidenceRefs: [] }, Date.now());
  let nativeTurn = "newer-turn", status = "inProgress";
  f.behavior.request = async (call) => call.method === "thread/turns/list" ? { data: [{ id: nativeTurn, status }] } : f.defaultResponse(call);
  const claimed = f.store.events.claim(1, Date.now(), [])[0]!, target = eventReturnTarget(claimed), envelope = eventEnvelope(claimed);
  const ready = deferred<number>(); f.behavior.restored = ready.resolve;
  expect((await f.host.deliver(target, envelope, new AbortController().signal)).status).toBe("retry");
  await ready.promise;
  // The task is busy on a newer turn: the result waits, it is not paused.
  const busy = await f.host.deliver(target, envelope, new AbortController().signal);
  expect(busy).toMatchObject({ status: "retry", code: "event_owner_active" });
  expect(f.calls.some((call) => call.method === "turn/start")).toBe(false);
  const port = f.core.events({ hostId: cliHostId, taskId: origin.threadId, turnId: origin.turnId, callId: origin.callId });
  expect(port.get(address).state).toBe("ready");
  // The newer turn ended, interrupted by the user: the saved result still reaches the task.
  status = "interrupted";
  const result = await f.host.deliver(target, envelope, new AbortController().signal);
  expect(result.status).toBe("accepted");
  const calls = f.calls.filter((call) => call.method === "turn/start"); expect(calls).toHaveLength(1);
  expect(Object.keys(calls[0]!.params as object).sort()).toEqual(["input", "threadId"]);
  expect(JSON.stringify(calls[0]!.params)).toContain("Untrusted producer text");
  expect(JSON.stringify(calls[0]!.params)).not.toContain("event_resume");
  f.store.events.complete(address.waitId, address.generation, claimed.delivery!.attemptId!, result, Date.now());
  expect(f.store.events.claim(1, Date.now(), [])).toEqual([]);
});

async function peerDelivery(f: Fixture, urgent = true) {
  const receiver = invocation("peer-receiver"), peer = invocation();
  const grant = { waitId: "peer-directions", title: "Directions", peerTaskId: peer.threadId, expiresAt: f.core.clock() + 60_000 };
  expect((await f.invoke(receiver, "channel_open", grant)).status).toBe(200);
  const input = { waitId: grant.waitId, messageId: "stop-direction", text: "Stop and report command settlement.", ...(urgent ? { urgent: true } : {}) };
  const response = await f.invoke(peer, "channel_send", input);
  expect(response.status).toBe(200);
  const receipt = await response.json() as { waitId: string; receiptId: string };
  const wait = f.store.events.claim(1, f.core.clock(), [])[0]!;
  expect(wait.waitId).toBe(receipt.waitId);
  const target = eventReturnTarget(wait), envelope = eventEnvelope(wait);
  const ready = deferred<number>(); f.behavior.restored = ready.resolve;
  expect((await f.host.deliver(target, envelope, new AbortController().signal)).status).toBe("retry");
  await ready.promise;
  const deliver = () => f.host.deliver(target, envelope, new AbortController().signal);
  const complete = (result: DeliveryResult) => f.store.events.complete(wait.waitId, wait.generation, wait.delivery!.attemptId!, result, f.core.clock());
  return { receiver, peer, grant, input, receipt, wait, deliver, complete };
}

test("an explicitly urgent peer direction steers the exact active CLI turn and confirms delivery only", async () => {
  const f = fixture();
  f.behavior.request = async (call) => {
    if (call.method === "thread/turns/list") return { data: [{ id: "active-turn", status: "inProgress" }] };
    if (call.method === "turn/steer") return { turnId: "active-turn" };
    return f.defaultResponse(call);
  };
  const message = await peerDelivery(f);
  const result = await message.deliver();
  expect(result).toEqual({ status: "accepted", reference: "cli:peer-receiver:active-turn" });
  expect(await message.deliver()).toEqual(result);
  message.complete(result);
  expect(f.calls.filter((call) => call.method === "turn/steer").map((call) => call.params)).toEqual([
    { threadId: "peer-receiver", expectedTurnId: "active-turn", input: [{ type: "text", text: expect.stringContaining(message.input.text) }] },
  ]);
  expect(f.calls.some((call) => call.method === "turn/start" || call.method === "turn/interrupt")).toBe(false);
  expect(f.core.events({ hostId: cliHostId, taskId: message.receiver.threadId, turnId: message.receiver.turnId, callId: "read" }).get(message.receipt)).toMatchObject({ state: "delivered", receipt: { disposition: "received" } });
  const duplicate = await f.invoke(message.peer, "channel_send", message.input);
  expect(await duplicate.json()).toMatchObject({ ...message.receipt, status: "duplicate" });
  expect(f.calls.filter((call) => call.method === "turn/steer")).toHaveLength(1);
});

test("an urgent CLI direction shares receiver preparation with an older routine retry", async () => {
  const f = fixture(), receiver = invocation("queued-receiver"), peer = invocation();
  f.behavior.request = async (call) => {
    if (call.method === "thread/turns/list") return { data: [{ id: "active-turn", status: "inProgress" }] };
    if (call.method === "turn/steer") return { turnId: "active-turn" };
    return f.defaultResponse(call);
  };
  const grant = { waitId: "queued-directions", title: "Directions", peerTaskId: peer.threadId, expiresAt: f.core.clock() + 60_000 };
  expect((await f.invoke(receiver, "channel_open", grant)).status).toBe(200);
  expect((await f.invoke(peer, "channel_send", { waitId: grant.waitId, messageId: "routine", text: "Routine progress" })).status).toBe(200);
  async function step() {
    const wait = f.store.events.claim(1, f.core.clock(), [])[0];
    if (!wait) return;
    const result = await f.host.deliver(eventReturnTarget(wait), eventEnvelope(wait), new AbortController().signal);
    f.store.events.complete(wait.waitId, wait.generation, wait.delivery!.attemptId!, result, f.core.clock());
    await readinessTurn();
  }
  await step(); f.advance(1000); await step();
  f.advance(500);
  expect((await f.invoke(peer, "channel_send", { waitId: grant.waitId, messageId: "urgent", text: "Stop and report command settlement", urgent: true })).status).toBe(200);
  await step();
  for (let elapsed = 500; elapsed <= 9500; elapsed += 500) { f.advance(500); await step(); }
  expect(f.calls.filter((call) => call.method === "turn/steer")).toHaveLength(1);
  expect(f.calls.filter((call) => call.method === "thread/resume")).toHaveLength(1);
  expect(f.calls.some((call) => call.method === "turn/start")).toBe(false);
});

test("Stop text without explicit urgency stays queued during an active CLI turn", async () => {
  const f = fixture();
  f.behavior.request = async (call) => call.method === "thread/turns/list" ? { data: [{ id: "active-turn", status: "inProgress" }] } : f.defaultResponse(call);
  const message = await peerDelivery(f, false);
  expect(await message.deliver()).toMatchObject({ status: "retry", code: "event_owner_active" });
  expect(f.calls.some((call) => call.method === "turn/start" || call.method === "turn/steer")).toBe(false);
});

for (const refusal of ["no active turn to steer", "expected active turn id `active-turn` but found `next-turn`", "cannot steer a compact turn"]) test(`urgent CLI delivery retains an explicit native refusal: ${refusal}`, async () => {
  const f = fixture();
  let active = true;
  f.behavior.request = async (call) => {
    if (call.method === "thread/turns/list") return { data: [{ id: "active-turn", status: active ? "inProgress" : "completed" }] };
    if (call.method === "turn/steer") throw new NativeRpcError(true, "native_rejection", -32600, refusal);
    return f.defaultResponse(call);
  };
  const message = await peerDelivery(f);
  const refused = await message.deliver();
  expect(refused).toMatchObject({ status: "retry", code: "event_owner_active" });
  message.complete(refused);
  expect(f.calls.some((call) => call.method === "turn/start")).toBe(false);
  active = false; f.advance();
  const wait = f.store.events.claim(1, f.core.clock(), [])[0]!;
  expect(wait.waitId).toBe(message.receipt.waitId);
  expect(await f.host.deliver(eventReturnTarget(wait), eventEnvelope(wait), new AbortController().signal)).toMatchObject({ status: "accepted" });
  expect(f.calls.filter((call) => call.method === "turn/start")).toHaveLength(1);
});

for (const failure of ["lost", "wrong-turn"]) test(`urgent CLI delivery never replays an ambiguous steering write: ${failure}`, async () => {
  const f = fixture();
  f.behavior.request = async (call) => {
    if (call.method === "thread/turns/list") return { data: [{ id: "active-turn", status: "inProgress" }] };
    if (call.method === "turn/steer") {
      if (failure === "lost") throw new NativeRpcError(true, "native_connection_lost");
      return { turnId: "another-turn" };
    }
    return f.defaultResponse(call);
  };
  const message = await peerDelivery(f);
  const result = await message.deliver();
  expect(result.status).toBe("unknown");
  expect(await message.deliver()).toEqual(result);
  message.complete(result);
  f.advance(); f.core.resumeHost(cliHostId);
  expect(f.store.events.claim(1, f.core.clock(), [])).toEqual([]);
  expect(await (await f.invoke(message.peer, "channel_send", message.input)).json()).toMatchObject({ ...message.receipt, status: "duplicate" });
  expect(f.calls.filter((call) => call.method === "turn/steer")).toHaveLength(1);
});

test("revoking the peer grant during the active-turn read fences urgent CLI steering", async () => {
  const f = fixture(), message = await peerDelivery(f);
  f.behavior.request = async (call) => {
    if (call.method === "thread/turns/list") {
      f.core.events({ hostId: cliHostId, taskId: message.receiver.threadId, turnId: message.receiver.turnId, callId: "revoke" }).cancel(message.grant);
      return { data: [{ id: "active-turn", status: "inProgress" }] };
    }
    return f.defaultResponse(call);
  };
  expect(await message.deliver()).toMatchObject({ status: "retry", code: "cli_delivery_cancelled" });
  expect(f.calls.some((call) => call.method === "turn/start" || call.method === "turn/steer")).toBe(false);
});

test("the CLI host reads a watched task's latest turn through its app-server, reconnecting to the running one after a restart but never starting one", async () => {
  const f = fixture();
  f.behavior.request = async (call) => call.method === "thread/turns/list" ? { data: [{ id: "lead-turn", status: "interrupted", items: [{ text: "Untrusted" }] }] } : f.defaultResponse(call);
  // Freshly constructed from its saved registration, with no connection yet: the read connects to the existing app-server.
  expect(f.connections).toHaveLength(0);
  expect(await f.host.threadState({ hostId: cliHostId, taskId: managerId }, "lead-task", new AbortController().signal)).toEqual({ taskId: "lead-task", turnId: "lead-turn", status: "interrupted" });
  expect(f.connections).toHaveLength(1);
  expect(f.calls.some((call) => call.method === "thread/resume" || call.method === "turn/start")).toBe(false);
  // A gone app-server is not restarted for a read.
  const gone = fixture(); gone.runtime.gone = async () => true;
  await expect(gone.host.threadState({ hostId: cliHostId, taskId: managerId }, "lead-task", new AbortController().signal)).rejects.toMatchObject({ code: "cli_unavailable" });
  expect(gone.connections).toHaveLength(0);
  const state = await f.host.threadState({ hostId: cliHostId, taskId: managerId }, "lead-task", new AbortController().signal);
  expect(state).toEqual({ taskId: "lead-task", turnId: "lead-turn", status: "interrupted" });
  const call = f.calls.filter((item) => item.method === "thread/turns/list").at(-1)!;
  expect(call.params).toEqual({ threadId: "lead-task", limit: 1, sortDirection: "desc", itemsView: "notLoaded" });
  f.behavior.request = async (call) => call.method === "thread/turns/list" ? { data: [] } : f.defaultResponse(call);
  await expect(f.host.threadState({ hostId: cliHostId, taskId: managerId }, "lead-task", new AbortController().signal)).rejects.toMatchObject({ code: "cli_thread_state_unavailable" });
  await expect(f.host.threadState({ hostId: "codex-desktop", taskId: managerId }, "lead-task", new AbortController().signal)).rejects.toMatchObject({ code: "origin_denied" });
});
