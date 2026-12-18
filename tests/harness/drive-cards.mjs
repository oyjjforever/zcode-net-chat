// Drives the fixture through a card's life: Lin Da sends a task, the card goes to Feishu, a
// press starts it with a project chosen, and the card on the message is replaced.
const base = "http://127.0.0.1:47999";
const post = async (path, body) => {
  const r = await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return r.json();
};
const get = async (path) => (await fetch(`${base}${path}`)).json();

const sent = await post("/peer", { action: "send", text: "卡片实测：按开始执行" });
const id = sent.itemId;
await new Promise((r) => setTimeout(r, 800));
const inbox = await post("/call", { op: "net_chat_inbox", args: { limit: 10, includeHandled: true } });
const task = inbox.result.structuredContent.items.find((entry) => entry.id === id);
console.log("1. arrived:", task.status, "card message:", task.feishuArrivedMessageId);
const feishu = await get("/feishu");
const card = feishu.sent.filter((entry) => entry && entry.card).at(-1)?.card;
console.log("   card buttons:", JSON.stringify(card?.body.elements.flatMap((e) => e.columns ?? []).flatMap((c) => c.elements).map((e) => [e.text.content, e.behaviors[0].value.a])), "preselected:", card?.body.elements.find((e) => e.tag === "select_static")?.value);

const pressed = await post("/feishu-press", { messageId: task.feishuArrivedMessageId, value: { t: id, a: "execute" }, formValue: { project: "p-shop-api" } });
console.log("2. press start ->", JSON.stringify(pressed).slice(0, 400));
const after = (await post("/call", { op: "net_chat_inbox", args: { limit: 10, includeHandled: true } })).result.structuredContent.items.find((entry) => entry.id === id);
console.log("   task:", after.status, "project:", JSON.stringify(after.project), "session:", after.sessionId);

const again = await post("/feishu-press", { messageId: task.feishuArrivedMessageId, value: { t: id, a: "execute" }, formValue: { project: "p-shop-web" } });
console.log("3. press start again ->", JSON.stringify(again).slice(0, 200));

const declined = await post("/peer", { action: "send", text: "卡片实测：按拒绝" });
await new Promise((r) => setTimeout(r, 800));
const declinedTask = (await post("/call", { op: "net_chat_inbox", args: { limit: 10, includeHandled: true } })).result.structuredContent.items.find((entry) => entry.id === declined.itemId);
const no = await post("/feishu-press", { messageId: declinedTask.feishuArrivedMessageId, value: { t: declined.itemId, a: "decline" } });
console.log("4. press decline ->", JSON.stringify(no).slice(0, 200));
const declinedAfter = (await post("/call", { op: "net_chat_inbox", args: { limit: 10, includeHandled: true } })).result.structuredContent.items.find((entry) => entry.id === declined.itemId);
console.log("   task:", declinedAfter.status);
const updates = (await get("/feishu")).sent;
console.log("5. what Feishu holds now (last 3):", JSON.stringify(updates.slice(-3).map((u) => u.card ? { card: u.card.header.title.content, last: u.card.body.elements.at(-1).content } : u)).slice(0, 500));
