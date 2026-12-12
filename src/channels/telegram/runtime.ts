import type { SeekerCore } from "../../core/seeker";
import { SeekerError } from "../../core/validation";
import { TelegramApi, TelegramError } from "./api";
import { TelegramChannel, TelegramOwnershipError } from "./channel";
import { loadTelegramConfig, readTelegramToken } from "./config";

type ReceiverStatus = "starting" | "running" | "conflict" | "stopped" | "recovering";

function failure(error: unknown): SeekerError {
  if (error instanceof TelegramOwnershipError) return new SeekerError("telegram_ownership", error.message);
  if (error instanceof TelegramError && error.status === 409) {
    return new SeekerError("telegram_conflict", "Telegram polling conflict (409). Stop other receivers and check for a webhook before running seeker telegram recover.");
  }
  return new SeekerError("telegram_receiver", error instanceof TelegramError ? error.message :
    "Telegram receiver stopped. Check bot identity, connectivity and the private store.");
}

/** Optional concrete adapter composition. Missing configuration performs no network I/O. */
export function loadTelegram(core: SeekerCore, dataDir: string, report: (message: string) => void) {
  const config = loadTelegramConfig(dataDir);
  if (!config) return;
  const api = new TelegramApi(readTelegramToken(config.tokenFile));
  if (api.botId !== config.botId) throw new SeekerError("telegram_identity", "The Telegram token belongs to a different bot than the saved pairing.");
  return telegramReceiver(core, new TelegramChannel(api, config, { report }), report);
}

export function telegramReceiver(core: SeekerCore, channel: TelegramChannel, report: (message: string) => void) {
  const controller = new AbortController();
  let task: Promise<void> | undefined;
  let status: ReceiverStatus = "stopped";

  function start(state: "starting" | "recovering"): Promise<void> {
    status = state;
    return new Promise<void>((resolve, reject) => {
      task = channel.run(core.channel(channel.id), controller.signal, () => {
        status = "running";
        resolve();
      }).then(() => {
        status = "stopped";
        reject(new SeekerError("telegram_receiver", "Telegram startup was cancelled."));
      }, (error: unknown) => {
        // run settles only after the previous claim has been released.
        const ready = status === "running";
        const reason = failure(error);
        status = reason.code === "telegram_receiver" ? "stopped" : "conflict";
        if (ready) report(reason.message);
        else reject(reason);
      });
    });
  }

  return {
    channel,
    receiverStatus: () => status,
    async startReceiver(): Promise<void> {
      if (task || controller.signal.aborted) throw new SeekerError("telegram_receiver", "The Telegram receiver has already been started or stopped.");
      await start("starting");
    },
    async recoverReceiver(): Promise<void> {
      if (!task || controller.signal.aborted) throw new SeekerError("telegram_receiver", "The Telegram service is unavailable.");
      if (status === "running") return;
      if (status === "starting" || status === "recovering") throw new SeekerError("telegram_busy", "Telegram startup or recovery is already in progress.");
      await start("recovering");
    },
    async stopReceiver(): Promise<void> {
      controller.abort();
      await task;
    },
  };
}
