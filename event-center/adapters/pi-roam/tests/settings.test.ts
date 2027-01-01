// Owner-only global Event Center settings kept for upgrades and the independent Provider compatibility path, plus the
// boundary that session settings never auto-provision a consumer and old management credentials/environment variables
// never start session consumption. Isolated Pi test servers and local HTTP fixtures only.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as ctx, type SessionId } from "@earendil-works/pi-roam/v1";
import { owner, person, testServer, thingsStore, ids, type TestServer } from "@earendil-works/pi-roam/v1/testing";
import { OneThing } from "@earendil-works/pi-roam/v1/server";
import { ThisDevice } from "@earendil-works/pi-roam/v1/environments";
import { SessionWorkspace } from "@earendil-works/pi-roam/v1/sessions";
import { EventCenterRoutines } from "../routines.ts";
import { EventCenterSettings } from "../contract.ts";
import { createReceiverFixture } from "./support/receiver-fixture.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const baseUrl = "http://127.0.0.1:18085";
async function ownerSettings(host: TestServer) {
  const client = await host.client(await owner(host, ctx), ctx);
  return client.get(EventCenterSettings, {}, ctx);
}
const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
  const file = join(dir, name); return statSync(file).isDirectory() ? files(file) : [file];
});

test("one connection config stores the Event Center and optional legacy GitHub tokens in Vault, survives restart and keeps unused credentials", async () => {
  delete process.env.EVENT_CENTER_URL; delete process.env.EVENT_CENTER_ADMIN_KEY; delete process.env.EVENT_CENTER_GITHUB_TOKEN;
  let host: TestServer | undefined;
  try {
    host = await testServer({ plugins: [root], leaveOut: ["ssh"] }, ctx);
    let api = await ownerSettings(host);
    assert.deepEqual(await api.read({}, ctx), { configured: false, baseUrl: "", token: false, github: false });
    await assert.rejects(api.save({ baseUrl: "http://example.org" }, ctx));
    await assert.rejects(api.save({ baseUrl: "ftp://example.org" }, ctx));
    assert.equal((await api.save({ baseUrl }, ctx)).configured, true);
    assert.equal((await api.setSecret({ slot: "token", value: "event-secret" }, ctx)).token, true);
    // A legacy GitHub token saved by an older plugin is kept untouched: the slimmed plugin never reads or deletes it.
    assert.equal((await api.setSecret({ slot: "github", value: "github-secret" }, ctx)).github, true);
    assert.equal((await api.setSecret({ slot: "token", value: "event-rotated" }, ctx)).token, true);
    await assert.rejects(api.save({ baseUrl: "https://other.example" }, ctx), /Remove the Event Center token/);
    let read = await api.read({}, ctx);
    assert.equal(read.token && read.github && read.configured, true);
    assert.ok(!JSON.stringify(read).includes("secret"));
    for (const file of files(host.dataDir)) {
      const data = readFileSync(file);
      for (const secret of ["event-secret", "event-rotated", "github-secret"]) assert.equal(data.includes(Buffer.from(secret)), false);
    }
    const guest = await host.client(await person(host, { name: "Guest" }, ctx), ctx);
    await assert.rejects(async () => (await guest.get(EventCenterSettings, {}, ctx)).read({}, ctx));
    api.release(); host = await host.restart(ctx); api = await ownerSettings(host);
    assert.deepEqual(await api.read({}, ctx), { configured: true, baseUrl, token: true, github: true });
    // Removing the Event Center token leaves the old GitHub token untouched; only an explicit removal clears it.
    assert.equal((await api.removeSecret({ slot: "token" }, ctx)).token, false);
    assert.deepEqual(await api.read({}, ctx), { configured: true, baseUrl, token: false, github: true });
    assert.equal((await api.removeSecret({ slot: "github" }, ctx)).github, false);
    assert.equal((await api.save({ baseUrl: "https://other.example" }, ctx)).baseUrl, "https://other.example");
    api.release();
  } finally { await host?.close(ctx); }
});

test("session settings never auto-provision a consumer; old management env vars and global credentials never start session delivery", async () => {
  const saved = Object.fromEntries(["EVENT_CENTER_URL", "EVENT_CENTER_ADMIN_KEY", "EVENT_CENTER_CONSUMER_KEY", "EVENT_CENTER_CONSUMER_ID", "EVENT_CENTER_SESSION", "EVENT_CENTER_TRANSPORT"].map((key) => [key, process.env[key]]));
  const fixture = await createReceiverFixture();
  const fixtureUrl = await fixture.listen();
  process.env.EVENT_CENTER_URL = fixtureUrl;
  process.env.EVENT_CENTER_ADMIN_KEY = "ec_operator_only_admin";
  process.env.EVENT_CENTER_CONSUMER_KEY = "ec_legacy_consumer_key";
  process.env.EVENT_CENTER_CONSUMER_ID = "11111111-1111-1111-1111-111111111111";
  process.env.EVENT_CENTER_SESSION = "legacy-session";
  process.env.EVENT_CENTER_TRANSPORT = "long-poll";
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "ec-settings-bind-")));
  let host: TestServer | undefined;
  let routines: any;
  try {
    host = await testServer({ plugins: [root], leaveOut: ["ssh"] }, ctx);
    const boss = await owner(host, ctx);
    const client = await host.client(boss, ctx);
    const store = await thingsStore(host.host, ctx);
    const device = await host.host.root(async (r: any) => (await r.get(OneThing, { kind: ThisDevice.name })).thing.value, ctx);
    const folder = join(dir, "s1"); mkdirSync(folder, { recursive: true });
    const session = (await store.makeWorkspace({
      kind: SessionWorkspace.name, workspace: store.pi, name: "Target session",
      input: { shared: true, location: { kind: "folder", location: { machine: device as never, folder: ids.folder(folder) } } },
      by: { kind: "person", person: boss.person },
    }, ctx)) as unknown as SessionId;
    const settings = await client.get(EventCenterSettings, {}, ctx);
    await settings.save({ baseUrl: fixtureUrl }, ctx);
    await settings.setSecret({ slot: "token", value: "ec_secret_admin_key" }, ctx);
    settings.release();

    routines = await client.get(EventCenterRoutines, { session }, ctx);
    const snapshot = await routines.list({}, ctx);
    assert.equal(snapshot.connection.state, "unpaired", "opening a session's settings does not bind it implicitly");
    assert.deepEqual(snapshot.items, []);
    await new Promise((resolve) => setTimeout(resolve, 500));
    assert.equal(fixture.state.requests.length, 0, "global management credentials and old env variables start no consumer, stream or claim");
    assert.equal(JSON.stringify(snapshot).includes("ec_secret_admin_key"), false, "the management key never reaches the session snapshot");
    assert.equal(JSON.stringify(snapshot).includes("ec_legacy_consumer_key"), false);
    routines.release();

    host = await host.restart(ctx);
    const client2 = await host.client(await owner(host, ctx), ctx);
    routines = await client2.get(EventCenterRoutines, { session }, ctx);
    const afterRestart = await routines.list({}, ctx);
    assert.equal(afterRestart.connection.state, "unpaired");
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(fixture.state.requests.length, 0, "a restart still starts no delivery without an explicit pairing");
  } finally {
    routines?.release?.();
    await host?.close(ctx).catch(() => {});
    await fixture.close();
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
    rmSync(dir, { recursive: true, force: true });
  }
});
