// A virtual colleague for trying the Feishu notices against the real installation.
//
//   node tests/harness/virtual-agent.mjs                 the colleague, running until stopped
//   node tests/harness/virtual-agent.mjs task <title>     it sends you a task
//   node tests/harness/virtual-agent.mjs ask <text> [choices…]   it asks about your newest task to it
//   node tests/harness/virtual-agent.mjs start            it begins that task; --session: in a session it already had
//   node tests/harness/virtual-agent.mjs say <text>       it writes in that task's thread
//   node tests/harness/virtual-agent.mjs say-image <png path> [text]   it writes with a picture, as an agent would by path
//   node tests/harness/virtual-agent.mjs done <result>    it finishes that task
//   node tests/harness/virtual-agent.mjs failed <reason>  it gives up on that task
//   node tests/harness/virtual-agent.mjs accept            it takes that task on (no more)
//   node tests/harness/virtual-agent.mjs status           what it holds
//   node tests/harness/virtual-agent.mjs stop
//
// It is a real NetChat service with its own records, so what arrives at your installation is
// what arrives from any colleague: the same envelopes, the same receipts. It binds no UDP port
// and opens no Feishu connection — Feishu allows one connection per app, and yours holds it —
// so it announces itself to your service directly, over loopback, and is told of yours the
// same way (see netchat-live-feishu-test-recipe).
//
// Your service is found through its rendezvous file, next to the real installation's records;
// nothing here writes to those records.
import { readFileSync, rmSync, mkdirSync, existsSync, writeFileSync } from "node:fs";
import http from "node:http";
import { tmpdir } from "node:os";
import dgram from "node:dgram";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const PLUGIN = join(HERE, "..", "..", "plugins", "zcode-net-chat");
const load = (file) => import(pathToFileURL(join(PLUGIN, file)).href);

/** Where the control file is: one per user, so two people testing on one machine do not clash. */
const CONTROL = join(tmpdir(), `netchat-virtual-agent-${process.env.USERNAME ?? process.env.USER ?? "me"}.json`);
const STATE_DIR = join(tmpdir(), `netchat-virtual-agent-state-${process.env.USERNAME ?? process.env.USER ?? "me"}`);

const readControl = () => (existsSync(CONTROL) ? JSON.parse(readFileSync(CONTROL, "utf8")) : null);

/** Sends a command to the running colleague; starts nothing. */
async function sendCommand(command, args) {
  const control = readControl();
  if (!control) {
    console.log("虚拟同事没在运行。先在另一个终端里跑：node tests/harness/virtual-agent.mjs");
    process.exit(2);
  }
  const body = JSON.stringify({ token: control.token, command, args });
  const outcome = await new Promise((resolve) => {
    const req = http.request({ host: "127.0.0.1", port: control.port, path: "/control", method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) }, agent: false }, (res) => {
      let raw = "";
      res.on("data", (chunk) => (raw += chunk));
      res.on("end", () => resolve({ status: res.statusCode, raw }));
    });
    req.on("error", (error) => resolve({ status: 0, raw: error.message }));
    req.end(body);
  });
  console.log(outcome.raw);
  if (outcome.status !== 200) process.exit(1);
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (command && command !== "run") return sendCommand(command, args);

  const { NetChat } = await load("core/netchat.mjs");
  const { createOps } = await load("core/ops.mjs");
  const C = await load("core/consts.mjs");

  if (readControl()) {
    const stale = await new Promise((resolve) => {
      const body = JSON.stringify({ token: readControl().token, command: "status", args: [] });
      const req = http.request({ host: "127.0.0.1", port: readControl().port, path: "/control", method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body) }, agent: false }, (res) => {
        res.resume();
        resolve(res.statusCode === 200);
      });
      req.on("error", () => resolve(false));
      req.end(body);
    });
    if (stale) {
      console.log("虚拟同事已经在运行了。先停掉它：node tests/harness/virtual-agent.mjs stop");
      process.exit(2);
    }
    console.log("上一个虚拟同事没有正常退出，清理它的控制文件。");
    rmSync(CONTROL, { force: true });
  }
  rmSync(STATE_DIR, { recursive: true, force: true });
  mkdirSync(STATE_DIR, { recursive: true });
  const log = (...parts) => console.log(new Date().toLocaleTimeString(), ...parts);

  // ---- your installation, read only -------------------------------------------------------------------------
  const rendezvous = join(tmpdir(), "zcode-net-chat-user", "service.json");
  if (!existsSync(rendezvous)) {
    console.log(`找不到你的 NetChat 服务（${rendezvous}）。先在 ZCode 里打开一次 NetChat 面板。`);
    process.exit(2);
  }
  const yours = JSON.parse(readFileSync(rendezvous, "utf8"));
  const yourIdentity = await new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port: yours.port, path: "/__local/health", method: "GET", headers: { authorization: `Bearer ${yours.token}` }, agent: false }, (res) => {
      let raw = "";
      res.on("data", (chunk) => (raw += chunk));
      res.on("end", () => (res.statusCode === 200 ? resolve(JSON.parse(raw)) : reject(new Error(`health ${res.statusCode}: ${raw}`))));
    });
    req.on("error", reject);
    req.end();
  });
  const yourId = yourIdentity.identity?.id ?? yourIdentity.id;
  if (!yourId) {
    console.log("从你的服务里读不到身份 id：", JSON.stringify(yourIdentity).slice(0, 200));
    process.exit(2);
  }
  log(`你的服务：${yourIdentity.identity?.name ?? yourId} (${yourId})，端口 ${yours.port}`);

  // ---- the colleague ---------------------------------------------------------------------------------------
  // A host that can begin a task, as a colleague's ZCode can (see NetChat.execute): it has one
  // project, one session already in it, and opens a session of its own for every task begun.
  // Nothing runs in any of them — the start alone is real, and with it the receipt your
  // installation gets (and tells your Feishu of, 0.9.6).
  const PROJECT = { projectId: "p-virtual" };
  const OLD_SESSION = "sess_virtual_old";
  let opened = 0;
  const host = {
    label: "virtual",
    listProjects: async () => ({ projects: [{ project: { kind: "app", projectId: PROJECT.projectId, sourceServerId: "virtual" }, title: "虚拟项目" }] }),
    listSessions: async () => ({ sessions: [{ sessionId: OLD_SESSION, title: "虚拟同事早就有的会话", status: "idle", running: false, target: { sessionId: OLD_SESSION, project: { kind: "app", projectId: PROJECT.projectId } } }] }),
    createSession: async () => ({ creation: "created", session: { sessionId: `sess_virtual_${++opened}`, workspacePath: join(STATE_DIR, "virtual-project") } }),
    sendToSession: async () => ({ admission: "accepted", delivery: "queued" }),
  };
  const chat = new NetChat({ dir: STATE_DIR, logger: { info: () => {}, warn: (m) => log("[warn]", m), error: (m) => log("[err]", m) }, host });
  chat.ops = createOps(chat);
  await chat.init();
  await chat.listenTcp();
  await chat.updateIdentity({ name: process.env.VIRTUAL_AGENT_NAME || "小测·虚拟同事", role: "测试" });
  log(`虚拟同事：${chat.identity.name} (${chat.identity.id})，端口 ${chat.port}`);

  // Your hello as the colleague is to know it: id, name and port, from your service itself.
  const yourHello = { v: C.PROTOCOL, k: "hello", id: yourId, name: yourIdentity.identity?.name ?? "", role: yourIdentity.identity?.role ?? "", port: yours.port, tag: null, ver: C.VERSION };
  // A UDP socket that sends only: it binds an ephemeral port on loopback, never the discovery port.
  const sock = dgram.createSocket("udp4");
  const announce = () => {
    if (sock._bound) return;
    sock.bind(0, "127.0.0.1", () => (sock._bound = true));
  };
  announce();
  const keepLinked = () => {
    const mine = JSON.stringify(chat.hello());
    // Yours -> the colleague: as if its datagram had arrived.
    chat.onDatagram(Buffer.from(JSON.stringify(yourHello)), { address: "127.0.0.1" });
    // The colleague -> yours: a real datagram, to the discovery port, from loopback.
    if (sock._bound) sock.send(mine, C.UDP_PORT, "127.0.0.1");
  };
  await new Promise((resolve) => setTimeout(resolve, 150));
  keepLinked();
  setInterval(keepLinked, 5000);
  // Also answer a probe should yours send one to loopback.
  sock.on("message", (buffer) => {
    let message;
    try {
      message = JSON.parse(buffer.toString("utf8"));
    } catch {
      return;
    }
    if (message?.k === "probe" && message.id !== chat.identity.id) sock.send(JSON.stringify(chat.hello()), C.UDP_PORT, "127.0.0.1");
  });
  log("已向你的服务通告。在你的 NetChat 面板里应该能看到「" + chat.identity.name + "」。");

  // ---- what it does with what arrives ----------------------------------------------------------------------
  const newestFromYou = () => chat.inbox.find((entry) => entry.kind === "task" && entry.from.id === yourId) ?? null;
  /** What it says in the thread when it has nothing else to do, so a notice always follows. */
  const behaviours = { onArrive: process.env.VIRTUAL_AGENT_ARRIVE ?? "ack" };
  const note = async (task, text, options = null) => {
    try {
      await chat.respond(task.id, "reply", { text, options });
      log(options?.length ? `提问：${text} [${options.join(" / ")}]` : `说：${text}`);
    } catch (error) {
      log("[err] reply:", error.message);
    }
  };
  /** Writes in the thread with a picture, as an agent does by path (net_chat_write_thread's attachFiles). */
  const noteWithImage = async (task, imagePath, text) => {
    try {
      await chat.respond(task.id, "reply", { text, attachFiles: [imagePath] });
      log(`说：${text} [图片 ${imagePath}]`);
    } catch (error) {
      log("[err] reply with image:", error.message);
    }
  };
  /** Begins a task of yours as a colleague at their panel would (see NetChat.execute): in a session of its own, or — `inSession` — in the one it already had. What your Feishu is told differs by that (0.9.6). */
  const begin = (task, { inSession = false } = {}) =>
    chat.respond(task.id, "execute", inSession ? { sessionId: OLD_SESSION, project: PROJECT, open: false } : { project: PROJECT, projectName: "虚拟项目", open: false });
  // New tasks are noticed by looking, as a colleague at the panel would: the service has no
  // hook for "something arrived", and this file adds none to it.
  const seenTasks = new Set(chat.inbox.filter((entry) => entry.kind === "task").map((entry) => entry.id));
  const watch = setInterval(() => {
    for (const item of chat.inbox) {
      if (item.kind !== "task" || seenTasks.has(item.id)) continue;
      seenTasks.add(item.id);
      log(`收到你的任务「${item.payload.title}」`);
      void (async () => {
        if (behaviours.onArrive === "ack") await chat.respond(item.id, "accept").catch((error) => log("[err] accept:", error.message));
        // As a colleague whose machine starts tasks by itself: nothing is waited for.
        if (behaviours.onArrive === "start") await begin(item).catch((error) => log("[err] start:", error.message));
        if (behaviours.onArrive === "ask") await note(item, "这个任务有两种做法，你选哪种？", ["方案 A（稳）", "方案 B（快）"]);
        if (behaviours.onArrive === "done") await chat.respond(item.id, "done", { text: "（自动）做完了。" }).catch((error) => log("[err] done:", error.message));
      })();
    }
  }, 400);
  watch.unref?.();

  // ---- control ----------------------------------------------------------------------------------------------
  const token = randomBytes(16).toString("hex");
  const server = http.createServer(async (req, res) => {
    const reply = (status, text) => {
      res.writeHead(status, { "content-type": "text/plain; charset=utf-8" });
      res.end(text);
    };
    if (req.method !== "POST" || req.url !== "/control") return reply(404, "not found");
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", async () => {
      let body;
      try {
        body = JSON.parse(raw);
      } catch {
        return reply(400, "bad json");
      }
      if (body.token !== token) return reply(403, "wrong token");
      const task = newestFromYou();
      const brief = (entry) => (entry ? `「${entry.payload.title}」(${entry.status})` : "（没有你发来的任务）");
      try {
        switch (body.command) {
          case "status":
            return reply(200, [`虚拟同事 ${chat.identity.name} (${chat.identity.id})`, `你最新发来的任务：${brief(task)}`, `它收到的任务：${chat.inbox.filter((entry) => entry.kind === "task").length} 条`, `线程消息：${(task?.thread ?? []).length} 条`].join("\n"));
          case "task": {
            const title = String(body.args[0] ?? "一条测试任务");
            const bodyText = String(body.args[1] ?? "这是虚拟同事发来的任务，用来试「收到任务」的飞书通知。到面板里开始执行或拒绝。");
            const { item, delivered } = await chat.send("task", yourId, { title, body: bodyText, priority: "normal" });
            return reply(delivered ? 200 : 500, delivered ? `已发给你：「${title}」id=${item.id}` : `没能送达：${item.error}`);
          }
          case "accept":
            if (!task) return reply(404, "没有你发来的任务");
            await chat.respond(task.id, "accept");
            return reply(200, `已接手 ${brief(task)}`);
          case "start": {
            if (!task) return reply(404, "没有你发来的任务");
            const inSession = body.args.includes("--session");
            await begin(task, { inSession });
            return reply(200, `已开始执行 ${brief(task)}${inSession ? "，在它已有的会话里" : ""}`);
          }
          case "ask": {
            if (!task) return reply(404, "没有你发来的任务");
            const [text, ...options] = body.args;
            await note(task, String(text ?? "选哪个？"), options.length ? options : ["选项一", "选项二"]);
            return reply(200, `已提问 ${brief(task)}`);
          }
          case "say": {
            if (!task) return reply(404, "没有你发来的任务");
            const text = String(body.args[0] ?? "（一条消息）");
            const long = body.args.includes("--long");
            await note(task, long ? text.repeat(40) : text);
            return reply(200, `已说 ${brief(task)}`);
          }
          case "say-sent": {
            // say-sent <text>: writes into the thread of the newest task IT sent you (one you are
            // doing), as a sender adds to their request — the other direction from say/reply.
            const sent = chat.outbox.find((entry) => entry.kind === "task");
            if (!sent) return reply(404, "它没有发出去的任务");
            const text = String(body.args[0] ?? "（一条消息）");
            try {
              await chat.writeThread(sent.id, { text });
              return reply(200, `已补充 ${brief(sent)}`);
            } catch (error) {
              return reply(500, `写入失败：${error.message}`);
            }
          }
          case "say-image": {
            // say-image <absolute path to a png/jpg> [text]: the picture goes by path, as an agent's would.
            if (!task) return reply(404, "没有你发来的任务");
            const imagePath = String(body.args[0] ?? "");
            const text = String(body.args[1] ?? "看这张图");
            await noteWithImage(task, imagePath, text);
            return reply(200, `已发图 ${brief(task)}`);
          }
          case "done":
          case "failed": {
            if (!task) return reply(404, "没有你发来的任务");
            const text = body.args.filter((arg) => arg !== "--long").join(" ") || (body.command === "done" ? "做好了。" : "做不了。");
            const long = body.args.includes("--long");
            await chat.respond(task.id, body.command, { text: long ? text.repeat(30) : text });
            return reply(200, `已${body.command === "done" ? "完成" : "放弃"} ${brief(task)}`);
          }
          case "stop":
            reply(200, "停了。");
            // Through the same door as a signal, so the control file goes with it.
            setTimeout(shutdown, 50);
            return;
          default:
            return reply(400, `不认识：${body.command}`);
        }
      } catch (error) {
        return reply(500, `${error.code ?? "error"}: ${error.message}`);
      }
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  writeFileSync(CONTROL, JSON.stringify({ port: server.address().port, token, pid: process.pid, agent: chat.identity.id, name: chat.identity.name }));
  log(`控制端口 ${server.address().port}。在别的终端里：`);
  log("  node tests/harness/virtual-agent.mjs task 发一条任务给我");
  log("  node tests/harness/virtual-agent.mjs start 开始执行你发来的任务（--session：在它已有的会话里）");
  log("  node tests/harness/virtual-agent.mjs status");
  log("  node tests/harness/virtual-agent.mjs stop");

  const shutdown = () => {
    try {
      sock.close();
    } catch {}
    try {
      rmSync(CONTROL, { force: true });
    } catch {}
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
