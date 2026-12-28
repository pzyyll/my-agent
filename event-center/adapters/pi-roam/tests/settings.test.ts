import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT as ctx } from "@earendil-works/pi-roam/v1";
import { owner, person, testServer, type TestServer } from "@earendil-works/pi-roam/v1/testing";
import { EventCenterSettings, EventCenterGrants } from "../contract.ts";

const root = fileURLToPath(new URL("../", import.meta.url));
const session = "01a2bbef-b404-7020-a45d-c64352a404ad";
async function settings(host: TestServer) {
  const client = await host.client(await owner(host, ctx), ctx);
  return client.get(EventCenterSettings, {}, ctx);
}

test("global Vault credentials survive restart, reconnect on replacement and never fall back after removal", async () => {
  const seen: string[] = [];
  const server = createServer((req) => {
    seen.push(req.headers.authorization ?? "");
    // Leave the long poll open. Changing settings must cancel it immediately.
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const baseUrl = `http://127.0.0.1:${address.port}`;
  const waitFor = async (key: string) => {
    for (let i = 0; i < 100 && !seen.includes(`Bearer ${key}`); i++)
      await new Promise((r) => setTimeout(r, 50));
    assert.ok(seen.includes(`Bearer ${key}`), "expected a claim with the selected key");
  };
  process.env.EVENT_CENTER_CONSUMER_KEY = "legacy-env";
  process.env.EVENT_CENTER_URL = baseUrl;
  delete process.env.EVENT_CENTER_SESSION;
  let host: TestServer | undefined;
  try {
    host = await testServer({ plugins: [root], leaveOut: ["ssh"] }, ctx);
    let api = await settings(host);
    assert.equal((await api.read({}, ctx)).configured, false);
    const config = { baseUrl, consumerId: "test-consumer", session };
    await assert.rejects(api.save({ ...config, baseUrl: "http://example.org" }, ctx));
    await assert.rejects(api.save({ ...config, baseUrl: "https://example.org/?key=invalid" }, ctx));
    await api.save(config, ctx);
    process.env.EVENT_CENTER_SESSION = session;
    for (const slot of ["admin", "github", "consumer"] as const) {
      const view = await api.setSecret({ slot, value: `private-${slot}` }, ctx);
      assert.equal(view[slot], true);
      assert.ok(!JSON.stringify(view).includes("private-"));
    }
    await waitFor("private-consumer");
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const file = join(dir, name);
        return statSync(file).isDirectory() ? files(file) : [file];
      });
    for (const file of files(host.dataDir)) {
      const content = readFileSync(file);
      for (const value of ["private-admin", "private-consumer", "private-github"]) {
        assert.equal(
          content.includes(Buffer.from(value)),
          false,
          "plaintext credential absent from persisted files",
        );
      }
    }
    const guest = await host.client(await person(host, { name: "Guest" }, ctx), ctx);
    await assert.rejects(async () => (await guest.get(EventCenterSettings, {}, ctx)).read({}, ctx));
    await assert.rejects(api.save({ ...config, baseUrl: "https://example.org" }, ctx));
    await api.setSecret({ slot: "consumer", value: "replaced" }, ctx);
    await waitFor("replaced");
    api.release();
    seen.length = 0;
    host = await host.restart(ctx);
    api = await settings(host);
    assert.deepEqual(
      { ...(await api.read({}, ctx)) },
      { ...config, configured: true, admin: true, consumer: true, github: true },
    );

    await waitFor("replaced");
    const grants = await (
      await host.client(await owner(host, ctx), ctx)
    ).get(EventCenterGrants, {}, ctx);
    await assert.rejects(
      grants.approve({ session: session as never, repository: "*", operations: ["history"] }, ctx),
    );
    grants.release();
    assert.equal((await api.removeSecret({ slot: "consumer" }, ctx)).consumer, false);
    const afterRemove = seen.length;
    await new Promise((r) => setTimeout(r, 700));
    assert.equal(seen.length, afterRemove, "no claim starts after removing the consumer key");
    for (const slot of ["admin", "github"] as const)
      assert.equal((await api.removeSecret({ slot }, ctx))[slot], false);
    assert.ok(!seen.includes("Bearer legacy-env"));
    api.release();
  } finally {
    server.closeAllConnections();
    server.close();
    await host?.close(ctx);
    delete process.env.EVENT_CENTER_CONSUMER_KEY;
    delete process.env.EVENT_CENTER_URL;
    delete process.env.EVENT_CENTER_SESSION;
  }
});
