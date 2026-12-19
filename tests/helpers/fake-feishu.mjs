// A stand-in for Feishu's two transports, so the bridge can be driven end to end in-process:
//
//   fakeFeishu.fetch   answers the HTTPS calls (tenant token, ws endpoint, send message, upload,
//                      download) and records every send in `sent`
//   FakeSocket         stands in for WsConnection: connect() opens at once, deliver() pushes a
//                      protobuf frame into the bridge as the server would, and what the bridge
//                      sends back (acks, pings) lands in `sent` too
//
// Frames are built with the real encoder, so every test also exercises the wire format.
import { decodeFrame, encodeFrame } from "../../plugins/zcode-net-chat/core/feishu-frame.mjs";

const json = (data, init = {}) => new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" }, ...init });

export function fakeFeishu({ appId = "cli_0123456789abcdef", appSecret = "secret-secret-secret" } = {}) {
  const sent = [];
  const calls = [];
  let messageSeq = 0;
  const fetchImpl = async (input, init = {}) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const path = url.pathname;
    const body = init.body && typeof init.body === "string" ? JSON.parse(init.body) : null;
    calls.push({ path, method: init.method ?? "GET", body });
    if (path === "/open-apis/auth/v3/tenant_access_token/internal") {
      if (body?.app_id !== appId || body?.app_secret !== appSecret) return json({ code: 99991663, msg: "app id or secret invalid" });
      return json({ code: 0, msg: "ok", tenant_access_token: "t-test", expire: 7200 });
    }
    if (path === "/callback/ws/endpoint") {
      // The handshake authenticates with the secret in the body; no bearer token is involved.
      if (body?.AppID !== appId || body?.AppSecret !== appSecret) return json({ code: 99991663, msg: "app id or secret invalid" });
      return json({ code: 0, msg: "success", data: { URL: "wss://example.invalid/ws?service_id=33554678&device_id=1", ClientConfig: { PingInterval: 120, ReconnectCount: -1, ReconnectInterval: 90, ReconnectNonce: 25 } } });
    }
    if (path === "/open-apis/im/v1/messages" && init.method === "POST") {
      const content = JSON.parse(body.content);
      // An id as Feishu would return one, so a reply to this message can be matched to it.
      const messageId = `om_sent_${++messageSeq}`;
      sent.push({ kind: "message", message_id: messageId, receive_id: body.receive_id, msg_type: body.msg_type, content });
      return json({ code: 0, msg: "success", data: { message_id: messageId, chat_id: "oc_test" } });
    }
    // A reply to a message (see FeishuBridge.postTo): into the chat of the message replied to,
    // which must be one this fake sent; the reply is recorded with the message it refers to.
    const reply = path.match(/^\/open-apis\/im\/v1\/messages\/(om_[A-Za-z0-9_]+)\/reply$/);
    if (reply && init.method === "POST") {
      const to = sent.find((entry) => entry.kind === "message" && entry.message_id === reply[1]);
      // Recalled, as Feishu refuses a reply to a message that is no longer there (230011).
      if (!to || to.recalled) return json({ code: 230011, msg: "The message is recalled." });
      const content = JSON.parse(body.content);
      const messageId = `om_sent_${++messageSeq}`;
      sent.push({ kind: "message", message_id: messageId, receive_id: to.receive_id, msg_type: body.msg_type, content, reply_to: reply[1] });
      return json({ code: 0, msg: "success", data: { message_id: messageId, chat_id: "oc_test", root_id: reply[1], parent_id: reply[1] } });
    }
    // A card replaced in place (see FeishuBridge.updateCard): PATCH on the message, the card in `content`.
    const patch = path.match(/^\/open-apis\/im\/v1\/messages\/(om_[A-Za-z0-9_]+)$/);
    if (patch && init.method === "PATCH") {
      const before = sent.find((entry) => entry.kind === "message" && entry.message_id === patch[1]);
      if (!before) return json({ code: 230001, msg: "message not found" });
      sent.push({ kind: "update", message_id: patch[1], content: JSON.parse(body.content) });
      return json({ code: 0, msg: "success", data: { message_id: patch[1] } });
    }
    if (path === "/open-apis/im/v1/files" || path === "/open-apis/im/v1/images") {
      // Read the upload to its end, as a server does, so no file stream is left open behind the send.
      if (init.body instanceof FormData) {
        for (const part of init.body.values()) if (part && typeof part.arrayBuffer === "function") await part.arrayBuffer().catch(() => {});
      }
      sent.push({ kind: "upload", path });
      return json({ code: 0, msg: "success", data: { file_key: "file_v3_test", image_key: "img_v3_test" } });
    }
    const resource = path.match(/^\/open-apis\/im\/v1\/messages\/(om_[A-Za-z0-9]+)\/resources\/((?:img|file)_[A-Za-z0-9_]+)$/);
    if (resource) {
      sent.push({ kind: "download", messageId: resource[1], key: resource[2], type: url.searchParams.get("type") });
      return new Response("fake bytes", { status: 200 });
    }
    return json({ code: 404, msg: `unexpected ${path}` }, { status: 404 });
  };

  const sockets = [];
  const connect = (url) => {
    const socket = new FakeSocket(url);
    sockets.push(socket);
    return socket;
  };
  /** Delivers a v2 message event to the most recently opened socket, as Feishu would. */
  const deliver = (event, { fragments = 1 } = {}) => {
    const socket = sockets.at(-1);
    const payload = Buffer.from(JSON.stringify(event), "utf8");
    const messageId = `msg-${Math.random().toString(36).slice(2, 10)}`;
    const size = Math.ceil(payload.length / fragments);
    for (let seq = 0; seq < fragments; seq++) {
      const part = payload.subarray(seq * size, (seq + 1) * size);
      socket.deliver(encodeFrame({
        SeqID: 1, LogID: 2, service: 33554678, method: 1,
        headers: [{ key: "type", value: "event" }, { key: "message_id", value: messageId }, { key: "sum", value: String(fragments) }, { key: "seq", value: String(seq) }, { key: "trace_id", value: "t" }],
        payload: part,
      }));
    }
  };
  return { fetchImpl, connect, sent, calls, sockets, deliver, appId, appSecret };
}

/**
 * Delivers a press on a card to the most recently opened socket, as Feishu would, and returns the
 * frame the bridge answers it with — the one a card's toast / new card rides in (see ackFor).
 * `response` is what Feishu shows for it: a toast and, as Feishu takes it, the card wrapped as
 * `{ type: "raw", data }`; null when the frame carried the code alone. `tag` is the component
 * pressed (a dropdown's own callback comes as "select_static", with the option picked in `option`).
 */
export async function pressCard(fake, { messageId, openId = "ou_zhangsan001", value = {}, formValue, tag = "button", option }) {
  const socket = fake.sockets.at(-1);
  const event = cardActionEvent({ messageId, openId, value, formValue, tag, option });
  const payload = Buffer.from(JSON.stringify(event), "utf8");
  // The answer mirrors the frame's SeqID (see ackFor); a ping, pong or an earlier press's answer
  // may land in between, so each press has a SeqID of its own.
  const SEQ = (fake.pressSeq = (fake.pressSeq ?? 7) + 1);
  socket.deliver(encodeFrame({
    SeqID: SEQ, LogID: 2, service: 33554678, method: 1,
    headers: [{ key: "type", value: "event" }, { key: "message_id", value: `card-${Math.random().toString(36).slice(2, 8)}` }, { key: "sum", value: "1" }, { key: "seq", value: "0" }, { key: "trace_id", value: "t" }],
    payload,
  }));
  // The bridge answers once the service has dealt with the press, or when it gives up waiting.
  const deadline = Date.now() + 4000;
  const answer = () => socket.out.map(decodeFrame).find((frame) => frame.SeqID === SEQ && frame.headerMap.biz_rt !== undefined);
  while (!answer() && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 10));
  const frame = answer();
  if (!frame) return { code: null, response: null };
  const body = JSON.parse(frame.payload.toString("utf8"));
  return { code: body.code, response: body.data ? JSON.parse(Buffer.from(body.data, "base64").toString("utf8")) : null };
}

/** A v2 `card.action.trigger` event as Feishu sends it (header + event, as the callback does). */
export function cardActionEvent({ messageId, openId = "ou_zhangsan001", value = {}, formValue, tag = "button", option }) {
  return {
    schema: "2.0",
    header: { event_id: `evt_${Math.random().toString(36).slice(2, 10)}`, token: "v", create_time: String(Date.now()), event_type: "card.action.trigger", tenant_key: "t", app_id: "cli_0123456789abcdef" },
    event: {
      operator: { tenant_key: "t", open_id: openId },
      token: "c",
      action: { tag, value, ...(option === undefined ? {} : { option }), ...(formValue ? { form_value: formValue } : {}) },
      host: "im_message",
      context: { open_message_id: messageId, open_chat_id: "oc_test" },
    },
  };
}

export class FakeSocket {
  constructor(url) {
    this.url = url;
    this.handlers = { open: [], text: [], binary: [], close: [], error: [] };
    this.out = [];
    this.closed = false;
  }
  on(event, handler) { (this.handlers[event] ??= []).push(handler); return this; }
  emit(event, ...args) { for (const h of this.handlers[event] ?? []) h(...args); }
  async connect() { this.emit("open"); }
  send(data) { this.out.push(Buffer.from(data)); return true; }
  close() { this.closed = true; }
  /** A frame arriving from the server. */
  deliver(buffer) { this.emit("binary", Buffer.from(buffer)); }
  serverCloses(code = 1006, reason = "") { this.emit("close", code, reason); }
}

/** A v2 `im.message.receive_v1` event as Feishu sends it. */
export function messageEvent({ messageId = `om_${Math.random().toString(36).slice(2, 12)}`, openId = "ou_zhangsan001", text = "把登录页的验证码改成 6 位", type = "text", content, chatType = "p2p", senderType = "user", parentId } = {}) {
  return {
    schema: "2.0",
    event_id: `evt_${Math.random().toString(36).slice(2, 10)}`,
    event_type: "im.message.receive_v1",
    create_time: String(Date.now()),
    event: {
      sender: { sender_id: { open_id: openId }, sender_type: senderType },
      message: {
        message_id: messageId,
        chat_type: chatType,
        message_type: type,
        content: content ?? JSON.stringify({ text }),
        create_time: String(Date.now()),
        ...(parentId ? { parent_id: parentId } : {}),
      },
    },
  };
}
