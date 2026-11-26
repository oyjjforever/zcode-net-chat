import assert from "node:assert/strict";
import dgram from "node:dgram";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import * as C from "../plugins/zcode-net-chat/core/consts.mjs";
import { createOps } from "../plugins/zcode-net-chat/core/ops.mjs";
import { NetChat } from "../plugins/zcode-net-chat/core/netchat.mjs";
import { requireTestMode } from "./helpers/env.mjs";

// Refuses to run unless NETCHAT_TEST_PORTS has moved the suite off the real installation.
requireTestMode();

// A second real installation cannot share the fixed discovery port on one machine, so the
// other agent is a bare UDP socket speaking the same datagrams.
const silence = { info() {}, warn() {}, error: (message) => console.error(message) };

function openPeer(onMessage) {
  const socket = dgram.createSocket("udp4");
  const received = [];
  socket.on("message", (buffer) => {
    let message;
    try {
      message = JSON.parse(buffer.toString("utf8"));
    } catch {
      return;
    }
    received.push(message);
    onMessage?.(message);
  });
  return new Promise((resolve) => {
    socket.bind(0, "127.0.0.1", () =>
      resolve({
        received,
        send: (message) => socket.send(JSON.stringify(message), C.UDP_PORT, "127.0.0.1"),
        sendRaw: (text) => socket.send(text, C.UDP_PORT, "127.0.0.1"),
        close: () => new Promise((done) => socket.close(() => done())),
      }),
    );
  });
}

async function until(predicate, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return predicate();
}

test("agents discover each other through hello and probe datagrams", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "netchat-test-udp-"));
  const chat = new NetChat({ dir, logger: silence, host: { label: "test" } });
  chat.ops = createOps(chat);
  await chat.start();
  const peer = await openPeer();
  t.after(async () => {
    await peer.close();
    await chat.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  const hello = {
    v: C.PROTOCOL,
    k: "hello",
    id: "nc_fakepeer0001",
    name: "Lin",
    role: "前端",
    port: 40001,
    tag: null,
    ver: "0.1.0",
  };
  peer.send(hello);
  assert.ok(await until(() => chat.listAgents().some((agent) => agent.id === hello.id)), "the hello was recorded");
  const agent = chat.listAgents().find((entry) => entry.id === hello.id);
  assert.deepEqual(
    { name: agent.name, role: agent.role, host: agent.host, port: agent.port, online: agent.online },
    { name: "Lin", role: "前端", host: "127.0.0.1", port: 40001, online: true },
  );

  // A probe from a newcomer is answered with our hello, unicast, so it need not wait for the next broadcast.
  peer.received.length = 0;
  peer.send({ v: C.PROTOCOL, k: "probe", id: "nc_fakepeer0001" });
  assert.ok(await until(() => peer.received.some((message) => message.k === "hello")), "probe answered");
  const answer = peer.received.find((message) => message.k === "hello");
  assert.equal(answer.id, chat.identity.id);
  assert.equal(answer.name, chat.identity.name);
  assert.equal(answer.port, chat.port);
  assert.equal(answer.tag, null, "no team key, so no tag");

  await chat.updateSettings({ teamKey: "team-secret", announce: true });
  peer.received.length = 0;
  peer.send({ v: C.PROTOCOL, k: "probe", id: "nc_fakepeer0001" });
  assert.ok(await until(() => peer.received.some((message) => message.tag)), "tagged hello");
  assert.match(peer.received.find((message) => message.tag).tag, /^[a-f0-9]{8}$/);
});

test("noise on the discovery port is ignored and a goodbye marks the agent offline", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "netchat-test-noise-"));
  const chat = new NetChat({ dir, logger: silence, host: { label: "test" } });
  chat.ops = createOps(chat);
  await chat.start();
  const peer = await openPeer();
  t.after(async () => {
    await peer.close();
    await chat.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  peer.sendRaw("this is not json");
  peer.sendRaw(JSON.stringify({ v: 1, k: "hello", id: "x", name: "bad", port: 70000 }));
  peer.sendRaw(JSON.stringify({ v: 1, k: "hello", id: "nc_noport000001", name: "no port" }));
  peer.sendRaw(JSON.stringify({ v: 1, k: "hello", id: chat.identity.id, name: "impostor", port: 47920 }));
  peer.sendRaw(JSON.stringify({ v: 99, k: "hello", id: "nc_future000001", name: "future", port: 47920 }));
  peer.sendRaw(JSON.stringify({ v: 1, k: "hello", id: "nc_valid0000001", name: "valid", port: 47920 }));
  assert.ok(await until(() => chat.peers.size > 0));
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.deepEqual(chat.listAgents().map((agent) => agent.id), ["nc_valid0000001"]);

  const seq = chat.seq;
  peer.send({ v: C.PROTOCOL, k: "bye", id: "nc_valid0000001" });
  assert.ok(await until(() => chat.seq > seq), "going offline is announced to listeners");
  assert.equal(chat.listAgents()[0].online, false);
  assert.equal(chat.listAgents()[0].lastSeenAgo, null);
});
