// Drives the fixture through a card's life: Lin Da sends a task, the card goes to Feishu, a
// press starts it — in a new session with the project chosen, or in a session that exists once
// another project is picked on the dropdown — and the card on the message is replaced; "decline"
// on another card declines it.
// The shape of what comes back from a press is what Feishu is handed: the card comes wrapped
// as { type: "raw", data } (its JSON alone is a body Feishu refuses with 200672).
const base = "http://127.0.0.1:47999";
const post = async (path, body) => {
  const r = await fetch(`${base}${path}`, { method: "POST", headers: { "application/json" }, body: JSON.stringify(body) });
  return r.json();
};
const get = async (path) => (await fetch(`${base}${path}`)).json();

// A card's elements, those inside its form and columns included. The project dropdown stands
// outside the form and the session dropdown and the buttons are in it (see NetChat.taskCard).
const nested = (elements = []) => elements.flatMap(function walk(e) { return [e, ...nested(e.elements ?? []), ...(e.columns ?? []).flatMap((c) => nested(c.elements ?? []))]; });
const projectDropdown = (card) => nested(card?.body?.elements).find((e) => e.tag === "select_static" && e.behaviors?.[0]?.value?.a === "project");
const dropdown = (card, name) => nested(card?.body?.elements).find((e) => e.tag === "select_static" && e.name === name);
const buttons = (card) => nested(card?.body?.elements).filter((e) => e.tag === "button");
const startValue = (card) => buttons(card).find((e) => e.behaviors[0].value.a === "execute").behaviors[0].value;
const lastLine = (card) => card?.body?.elements?.at(-1)?.content ?? "";
const inboxItem = async (id) => (await post("/call", { op: "net_chat_inbox", args: { limit: 10, includeHandled: true } })).result.structuredContent.items.find((entry) => entry.id === id);
const arrive = async (text) => {
  const sent = await post("/peer", { action: "send", text });
  await new Promise((r) => setTimeout(r, 800));
  return inboxItem(sent.itemId);
};
const press = async (messageId, value, formValue, extra = {}) => {
  const answer = await post("/feishu-press", { messageId, value, formValue, ...extra });
  console.log("   press ->", JSON.stringify(answer).slice(0, 400));
  return answer;
};
// Picks a project on the card's dropdown: the dropdown's own callback, the option in `option`.
const pickProject = (messageId, taskId, option) => press(messageId, { t: taskId, a: "project" }, undefined, { tag: "select_static", option });
const show = (card) => {
  const project = projectDropdown(card);
  const session = dropdown(card, "session");
  console.log("   buttons:", JSON.stringify(buttons(card).map((e) => [e.text.content, e.behaviors[0].value])));
  console.log("   project dropdown:", JSON.stringify(project?.options.map((o) => o.value)), "chosen to begin with:", project?.initial_option ?? "(nothing: the placeholder asks)");
  console.log("   session dropdown:", session ? JSON.stringify(session.options.map((o) => o.text.content)) : "(none: nothing to pick for this project)");
};

const task = await arrive("卡片实测：换个项目放进已有会话");
console.log("1. arrived:", task.status, "card message:", task.feishuArrivedMessageId);
const card = (await get("/feishu")).sent.filter((entry) => entry && entry.card).at(-1)?.card;
show(card);

// Another project picked on the dropdown: the card comes back with that project's sessions.
const picked = await pickProject(task.feishuArrivedMessageId, task.id, "p-shop-api");
const reshowed = picked.response?.card?.data;
console.log("2. pick another project ->", picked.response?.card?.type, "| chosen:", projectDropdown(reshowed)?.initial_option, "| sessions:", JSON.stringify(dropdown(reshowed, "session")?.options.map((o) => o.text.content)));
show(reshowed);

// "start" on the card as it came back, with a session that exists picked: the task is put in
// it, in the project the card lists it under.
const pressed = await press(task.feishuArrivedMessageId, startValue(reshowed), { session: "sess_api_1" });
const after = await inboxItem(task.id);
console.log("3. press start, in a session that exists -> task:", after.status, "session:", after.sessionId, "reused:", after.reusedSession, "project:", JSON.stringify(after.project));
console.log("   card answered with:", JSON.stringify({ type: pressed.response?.card?.type, last: lastLine(pressed.response?.card?.data) }));

// Pressing "start" again on the old card (a press already on its way): nothing runs twice.
const again = await press(task.feishuArrivedMessageId, startValue(reshowed));
console.log("4. press start again ->", again.response?.toast?.content, "| card:", again.response?.card?.type, lastLine(again.response?.card?.data));

// "start" with "a new session" picked: a session of its own, in the project the card was made for.
const fresh = await arrive("卡片实测：新建会话");
const freshCard = (await get("/feishu")).sent.filter((entry) => entry && entry.card).at(-1)?.card;
const freshPressed = await press(fresh.feishuArrivedMessageId, startValue(freshCard), { session: "__new__" });
const freshAfter = await inboxItem(fresh.id);
console.log("5. press start, a new session -> task:", freshAfter.status, "session:", freshAfter.sessionId, "project:", JSON.stringify(freshAfter.project));

// "decline" on another card: declined, and answered with a card Feishu takes.
const declined = await arrive("卡片实测：按拒绝");
const no = await press(declined.feishuArrivedMessageId, { t: declined.id, a: "decline" });
const declinedAfter = await inboxItem(declined.id);
console.log("6. press decline -> task:", declinedAfter.status, "| answered:", no.response?.toast?.content, JSON.stringify(no.response?.card?.type), lastLine(no.response?.card?.data));

// What Feishu holds now: each message's card as it was last replaced.
const updates = await get("/feishu");
console.log("7. what Feishu holds now (last 4):", JSON.stringify(updates.sent.slice(-4).map((u) => u.card ? { card: u.card.header.title.content, last: lastLine(u.card) } : u)).slice(0, 600));
