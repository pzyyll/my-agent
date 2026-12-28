import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/pi-roam/v1";
import { owner, person, testServer, type TestServer } from "@earendil-works/pi-roam/v1/testing";
import { EventCenterSettings } from "../contract.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const baseUrl = "http://127.0.0.1:18085";
async function ownerSettings(host: TestServer) {
  const client = await host.client(await owner(host, ctx), ctx);
  return client.get(EventCenterSettings, {}, ctx);
}
const files = (dir: string): string[] => readdirSync(dir).flatMap((name) => {
  const file = join(dir, name); return statSync(file).isDirectory() ? files(file) : [file];
});

test("one connection config stores the Event Center and optional GitHub tokens in Vault and survives restart", async () => {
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
    assert.equal((await api.removeSecret({ slot: "github" }, ctx)).github, false);
    assert.equal((await api.removeSecret({ slot: "token" }, ctx)).token, false);
    assert.equal((await api.save({ baseUrl: "https://other.example" }, ctx)).baseUrl, "https://other.example");
    api.release();
  } finally { await host?.close(ctx); }
});
