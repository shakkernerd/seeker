import { expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TelegramApi } from "../src/channels/telegram/api";
import { TelegramChannel } from "../src/channels/telegram/channel";
import { claimReceiver } from "../src/channels/telegram/receiver-lock";
import { telegramReceiver } from "../src/channels/telegram/runtime";
import { DeliveryPump } from "../src/core/delivery";
import { SeekerCore } from "../src/core/seeker";
import { fixtureBinding, fixtureDecision } from "../src/local/fixture";
import { listenOperator, operatorRequest } from "../src/local/operator";
import { SqliteExchangeStore } from "../src/store/sqlite";

test("private recovery resumes one receiver at the committed cursor without replaying unknown sends", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sk-tg-"));
  const store = new SqliteExchangeStore(":memory:"), core = new SeekerCore(store);
  const recipient = { channelId: "telegram:123456789", actorId: "42", conversationId: "42" };
  core.bind({ ...fixtureBinding, recipient });
  const manager = core.manager(fixtureBinding.origin);
  const offsets: (number | undefined)[] = [];
  let webhook = false, conflict = true, sends = 0, verified = 0, now = 0;
  let failPoll!: () => void, report!: (reason: string) => void;
  const fail = new Promise<void>((resolve) => { failPoll = resolve; });
  const stopped = new Promise<string>((resolve) => { report = resolve; });
  const ok = (result: unknown) => Response.json({ ok: true, result });
  const api = new TelegramApi("123456789:TEST_TOKEN_NOT_REAL_0123456789ABCDE", async (url, init) => {
    if (url.endsWith("/getMe")) { verified++; return ok({ id: 123456789, is_bot: true, username: "test_bot" }); }
    if (url.endsWith("/getWebhookInfo")) return ok({ url: webhook ? "https://private.invalid" : "" });
    if (url.endsWith("/sendMessage")) {
      if (++sends === 1) throw new Error("Response lost after acceptance");
      return ok({ message_id: 102, chat: { type: "private", id: 42 } });
    }
    offsets.push(JSON.parse(String(init.body)).offset);
    if (offsets.length === 1) return ok([{ update_id: 7 }]);
    await fail;
    if (conflict) return Response.json({ ok: false, error_code: 409, description: "sensitive" }, { status: 409 });
    if (offsets.length === 4) return ok([{ update_id: 8 }]);
    return new Promise<Response>((_, reject) => init.signal!.addEventListener("abort", () => reject(new Error("cancelled")), { once: true }));
  });
  const channel = new TelegramChannel(api, recipient, { claim: (id) => claimReceiver(id, dir), now: () => now });
  const receiver = telegramReceiver(core, channel, report);
  const pump = new DeliveryPump(core, [channel], []);
  const send = async (requestId: string) => {
    now += 2_000;
    manager.submit({ requestId, decision: fixtureDecision });
    pump.tick();
    while (pump.inFlight) await Bun.sleep(1);
    return store.get(requestId)!.deliveries[0]!;
  };
  const recover = () => operatorRequest(dir, "/telegram/recover", "POST", 2_000);
  const socket = join(dir, "service.sock");
  const operator = await listenOperator(dir, { telegram: receiver });
  const status = async () => (await operatorRequest(dir, "/status", "GET", 2_000)).json();
  try {
    await receiver.startReceiver();
    expect(await status()).toEqual({ desktop: "unconfigured", cli: "unconfigured", telegram: "running" });
    expect((await send("uncertain")).state).toBe("unknown");
    failPoll();
    expect(await stopped).toContain("conflict (409)");
    expect(receiver.receiverStatus()).toBe("conflict");
    expect(await status()).toEqual({ desktop: "unconfigured", cli: "unconfigured", telegram: "conflict" });
    expect((await send("blocked")).code).toBe("telegram-receiver-stopped");
    expect(offsets).toEqual([undefined, 8]);

    const release = await claimReceiver(api.botId, dir);
    try { expect((await recover()).status).toBe(409); }
    finally { await release(); }
    expect(verified).toBe(1);
    webhook = true;
    expect(await (await recover()).json()).toEqual({ error: "telegram_ownership" });
    webhook = false;
    expect(await (await recover()).json()).toEqual({ error: "telegram_conflict" });
    expect((await send("still-blocked")).code).toBe("telegram-receiver-stopped");
    expect(offsets).toEqual([undefined, 8, 8]);
    conflict = false;
    expect((await operatorRequest(dir, "/telegram/recover", "GET", 2_000)).status).toBe(404);
    chmodSync(socket, 0o666);
    expect(recover).toThrow("private and owned");
    chmodSync(socket, 0o600);
    expect(await (await recover()).json()).toEqual({ receiver: "running" });
    expect((await recover()).status).toBe(200);
    expect(await status()).toEqual({ desktop: "unconfigured", cli: "unconfigured", telegram: "running" });
    expect(verified).toBe(4);
    expect(offsets).toEqual([undefined, 8, 8, 8, 9]);
    expect((await send("resumed")).state).toBe("accepted");
    expect(store.get("uncertain")!.deliveries[0]!.state).toBe("unknown");
    expect(sends).toBe(2);
  } finally {
    pump.stop();
    await receiver.stopReceiver();
    await operator.close();
    store.close();
    const released = !existsSync(socket) && !existsSync(join(dir, "123456789.lock"));
    rmSync(dir, { recursive: true, force: true });
    expect(released).toBe(true);
  }
});
