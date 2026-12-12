import { afterEach, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { CodexDesktopLifecycle } from "../src/hosts/codex/desktop.ts";
import type { DesktopOwner, DesktopProfile } from "../src/hosts/codex/desktop-owner.ts";

const directories: string[] = [];
afterEach(() => { for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true }); });
const observed = (owner: DesktopOwner) => ({ app: owner.app, server: owner.server, userDataPath: owner.profile.userDataPath, codexHome: owner.profile.codexHome, sqliteHome: owner.profile.sqliteHome });

function fixture() {
  const directory = mkdtempSync(join(tmpdir(), "seeker-desktop-test-")); directories.push(directory);
  const profile: DesktopProfile = { appPath: "/Applications/Registered.app", appVersion: "1.0.0", appBuild: "1", userDataPath: "/private/desktop-profile", codexHome: "/private/codex-home", sqliteHome: "/private/codex-sqlite" };
  const owner: DesktopOwner = {
    profile,
    app: { pid: 101, parentPid: 1, startedAt: "Sat Sep 19 10:00:00 2026", executable: `${profile.appPath}/Contents/MacOS/Registered` },
    server: { pid: 102, parentPid: 101, startedAt: "Sat Sep 19 10:00:01 2026", executable: `${profile.appPath}/Contents/Resources/codex` },
  };
  let instances = [observed(owner)];
  const opened: DesktopProfile[] = [];
  const operations = {
    inspect: async () => instances,
    start: async (value: DesktopProfile, signal: AbortSignal) => { signal.throwIfAborted(); opened.push(value); instances = [observed(owner)]; },
    pipe: () => "/private/qualified-app-tools.sock",
  };
  const statePath = join(directory, "codex-desktop.json");
  const lifecycle = new CodexDesktopLifecycle(statePath, operations);
  return { statePath, owner, profile, opened, operations, lifecycle, instances: (value: typeof instances) => { instances = value; } };
}

test("only an admitted native manager pins durable Desktop recovery, without borrowing legacy identity", async () => {
  const f = fixture();
  await f.lifecycle.connected(undefined); await f.lifecycle.admitted(undefined);
  expect(existsSync(f.statePath)).toBe(false);
  await f.lifecycle.connected(f.owner);
  expect(existsSync(f.statePath)).toBe(false);
  await f.lifecycle.admitted(f.owner);
  expect(JSON.parse(readFileSync(f.statePath, "utf8"))).toEqual({ version: 1, owner: f.owner });
  expect(statSync(f.statePath).mode & 0o777).toBe(0o600);
  await expect(f.lifecycle.connected(undefined)).rejects.toThrow();
  expect(() => f.lifecycle.ready(undefined)).toThrow();
  f.lifecycle.ready(f.owner);
});

test("service restart can reuse the pinned live owner or start its stopped profile without selecting a task", async () => {
  const f = fixture();
  await f.lifecycle.connected(f.owner); await f.lifecycle.admitted(f.owner);
  const restarted = new CodexDesktopLifecycle(f.statePath, f.operations);
  await restarted.prepare(new AbortController().signal, () => true);
  expect(f.opened).toHaveLength(0);
  f.instances([]);
  await restarted.prepare(new AbortController().signal, () => true);
  expect(f.opened).toEqual([f.profile]);
});

test("a manually restarted app qualifies the native owner only with the same actual native profile", async () => {
  const f = fixture();
  await f.lifecycle.connected(f.owner); await f.lifecycle.admitted(f.owner);
  const replacement: DesktopOwner = { ...f.owner, profile: { ...f.profile, appVersion: "1.1.0", appBuild: "2" }, app: { ...f.owner.app, pid: 201 }, server: { ...f.owner.server, pid: 202, parentPid: 201 } };
  f.instances([observed(replacement)]);
  await f.lifecycle.prepare(new AbortController().signal, () => true);
  expect(f.opened).toHaveLength(0);
  expect(JSON.parse(readFileSync(f.statePath, "utf8")).owner).toEqual(f.owner);
  f.instances([{ ...observed(replacement), codexHome: "/private/other-home" }]);
  await expect(f.lifecycle.prepare(new AbortController().signal, () => true)).rejects.toThrow("registered native profile and storage");
  expect(f.opened).toHaveLength(0);
  f.instances([observed(replacement)]);
  await expect(f.lifecycle.connected({ ...replacement, profile: { ...replacement.profile, codexHome: "/private/other-home" } })).rejects.toThrow("different registered Desktop profile");
  await f.lifecycle.connected(replacement);
  expect(JSON.parse(readFileSync(f.statePath, "utf8")).owner.profile.appBuild).toBe("2");
  await f.lifecycle.prepare(new AbortController().signal, () => true);
  expect(f.opened).toHaveLength(0);
  expect(() => f.lifecycle.ready(f.owner)).toThrow("registered Desktop owner");
  await expect(f.lifecycle.admitted(f.owner)).rejects.toThrow("registered Desktop owner");
});

test("multiple running instances and changed native storage cannot replace registration", async () => {
  const f = fixture();
  await f.lifecycle.connected(f.owner); await f.lifecycle.admitted(f.owner);
  f.instances([
    observed(f.owner),
    { ...observed(f.owner), app: { ...f.owner.app, pid: 201 }, server: { ...f.owner.server, pid: 202, parentPid: 201 } },
  ]);
  await expect(f.lifecycle.prepare(new AbortController().signal, () => true)).rejects.toThrow("More than one Desktop");
  await expect(f.lifecycle.connected(f.owner)).rejects.toThrow("could not be verified");
  await expect(f.lifecycle.connected({ ...f.owner, profile: { ...f.profile, sqliteHome: "/private/other-sqlite" } })).rejects.toThrow("different registered Desktop profile");
  expect(f.opened).toHaveLength(0);
  expect(JSON.parse(readFileSync(f.statePath, "utf8")).owner).toEqual(f.owner);
});

test("cancellation after owner inspection prevents the launch command", async () => {
  const f = fixture();
  await f.lifecycle.connected(f.owner); await f.lifecycle.admitted(f.owner);
  const controller = new AbortController();
  const cancelled = new CodexDesktopLifecycle(f.statePath, { ...f.operations, inspect: async () => { controller.abort(); return []; } });
  await expect(cancelled.prepare(controller.signal, () => true)).rejects.toThrow();
  expect(f.opened).toHaveLength(0);
});

test("a manager transfer during asynchronous inspection prevents background startup", async () => {
  const f = fixture();
  await f.lifecycle.connected(f.owner); await f.lifecycle.admitted(f.owner);
  let current = true;
  const transferred = new CodexDesktopLifecycle(f.statePath, { ...f.operations, inspect: async () => { current = false; return []; } });
  await expect(transferred.prepare(new AbortController().signal, () => current)).rejects.toThrow("manager assignment changed");
  expect(f.opened).toHaveLength(0);
});

test("missing native storage evidence cannot fall back to a cold-start default", async () => {
  const f = fixture(), incomplete = structuredClone(f.owner);
  delete incomplete.profile.sqliteHome;
  f.instances([observed(incomplete)]);
  await f.lifecycle.connected(incomplete); await f.lifecycle.admitted(incomplete);
  f.instances([]);
  await expect(f.lifecycle.prepare(new AbortController().signal, () => true)).rejects.toThrow("original native storage directory");
  expect(f.opened).toHaveLength(0);
});

test("a dangling registration link and a newly appeared file are preserved", async () => {
  const f = fixture(), target = join(f.statePath, "missing");
  symlinkSync(target, f.statePath);
  expect(() => new CodexDesktopLifecycle(f.statePath, f.operations)).toThrow();
  expect(lstatSync(f.statePath).isSymbolicLink()).toBe(true);
  expect(readlinkSync(f.statePath)).toBe(target);
  rmSync(f.statePath);
  await f.lifecycle.connected(f.owner);
  writeFileSync(f.statePath, "unrelated private state", { mode: 0o600 });
  await expect(f.lifecycle.admitted(f.owner)).rejects.toThrow();
  expect(readFileSync(f.statePath, "utf8")).toBe("unrelated private state");
});

test("an intermediate PID is no authority without a matching live inspection, including after service restart", async () => {
  const f = fixture();
  const indirect = { ...f.owner, server: { ...f.owner.server, parentPid: 200 } };
  await expect(f.lifecycle.connected(indirect)).rejects.toThrow("could not be verified");
  await expect(f.lifecycle.admitted(indirect)).rejects.toThrow("Qualify");
  expect(existsSync(f.statePath)).toBe(false);
  f.instances([observed(indirect)]);
  await f.lifecycle.connected(indirect);
  await f.lifecycle.admitted(indirect);
  const restarted = new CodexDesktopLifecycle(f.statePath, f.operations);
  expect((await restarted.prepare(new AbortController().signal, () => true)).owner).toEqual(indirect);
  for (const change of [{ parentPid: 999 }, { startedAt: "Sat Sep 19 10:00:04 2026" }]) {
    f.instances([observed({ ...indirect, server: { ...indirect.server, ...change } })]);
    await expect(restarted.connected(indirect)).rejects.toThrow("could not be verified");
  }
  expect(f.opened).toHaveLength(0);
});
