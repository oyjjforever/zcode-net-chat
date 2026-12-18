// Drives the fixture through a card's life: Lin Da sends a task, the card goes to Feishu, a
// press starts it — in a session that exists, or in a new one with the project chosen — and the
// card on the message is replaced; "decline" on another card declines it.
// The shape of what comes back from a press is what Feishu is handed: the card comes wrapped
// as { type: "raw", data } (its JSON alone is a body Feishu refuses with 200672).
const base = "http://127.0.0.1:47999";
const post = async (path, body) => {
  const r = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return r.json();
};
const get = async (path) => (await fetch(`${base}${path}`)).json();

// A card's elements, those inside its form and columns included (the dropdowns and the buttons
// sit in one form, see NetChat.taskCard).
const nested = (elements = []) => elements.flatMap(function walk(e) { return [e, ...nested(e.elements ?? []), ...(e.columns ?? []).flatMap((c) => nested(c.elements ?? []))]; });
const dropdown = (card, name) => nested(card?.body?.elements).find((e) => e.tag === "select_static" && e.name === name);
const buttons = (card) => nested(card?.body?.elements).filter((e) => e.tag === "button");
const lastLine = (card) => card?.body?.elements?.at(-1)?.content ?? "";
const inboxItem = async (id) => (await post("/call", { op: "net_chat_inbox", args: { limit: 10, includeHandled: true } })).result.structuredContent.items.find((entry) => entry.id === id);
const arrive = async (text) => {
  const sent = await post("/peer", { action: "send", text });
  await new Promise((r) => setTimeout(r, 800));
  return inboxItem(sent.itemId);
};
const press = async (messageId, value, formValue) => {
  const answer = await post("/feishu-press", { messageId, value, formValue });
  console.log("   press ->", JSON.stringify(answer).slice(0, 400));
  return answer;
};
const show = (card) => {
  const project = dropdown(card, "project");
  const session = dropdown(card, "session");
  console.log("   buttons:", JSON.stringify(buttons(card).map((e) => [e.text.content, e.behaviors[0].value.a])));
  console.log("   project dropdown:", JSON.stringify(project?.options.map((o) => o.value)), "chosen to begin with:", project?.initial_option ?? "(nothing: the placeholder asks)");
  console.log("   session dropdown:", session ? JSON.stringify(session.options.map((o) => o.text.content)) : "(none: this host cannot run a task in a session that exists)");
};

const task = await arrive("卡片实测：放进已有会话");
console.log("1. arrived:", task.status, "card message:", task.feishuArrivedMessageId);
const card = (await get("/feishu")).sent.filter((entry) => entry && entry.card).at(-1)?.card;
show(card);

// "start" with a session that exists picked: the task is put in it, and the project kept for it
// is the session's own (shop-api), not the one picked above for a new session.
const pressed = await press(task.feishuArrivedMessageId, { t: task.id, a: "execute" }, { project: "p-shop-web", session: "sess_api_1" });
const after = await inboxItem(task.id);
console.log("2. press start, in a session that exists -> task:", after.status, "session:", after.sessionId, "reused:", after.reusedSession, "project:", JSON.stringify(after.project));
console.log("   card answered with:", JSON.stringify({ type: pressed.response?.card?.type, last: lastLine(pressed.response?.card?.data) }));

// Pressing "start" again on the old card (a press already on its way): nothing runs twice.
const again = await press(task.feishuArrivedMessageId, { t: task.id, a: "execute" }, { project: "p-shop-web" });
console.log("3. press start again ->", again.response?.toast?.content, "| card:", again.response?.card?.type, lastLine(again.response?.card?.data));

// "start" with "a new session" picked: a session of its own, in the project picked above.
const fresh = await arrive("卡片实测：新建会话");
const freshPressed = await press(fresh.feishuArrivedMessageId, { t: fresh.id, a: "execute" }, { project: "p-shop-web", session: "__new__" });
const freshAfter = await inboxItem(fresh.id);
console.log("4. press start, a new session -> task:", freshAfter.status, "session:", freshAfter.sessionId, "project:", JSON.stringify(freshAfter.project));

// "decline" on another card: declined, and answered with a card Feishu takes.
const declined = await arrive("卡片实测：按拒绝");
const no = await press(declined.feishuArrivedMessageId, { t: declined.id, a: "decline" });
const declinedAfter = await inboxItem(declined.id);
console.log("5. press decline -> task:", declinedAfter.status, "| answered:", no.response?.toast?.content, JSON.stringify(no.response?.card?.type), lastLine(no.response?.card?.data));

// What Feishu holds now: each message's card as it was last replaced.
const updates = await get("/feishu");
console.log("6. what Feishu holds now (last 4):", JSON.stringify(updates.sent.slice(-4).map((u) => u.card ? { card: u.card.header.title.content, last: lastLine(u.card) } : u)).slice(0, 600));
