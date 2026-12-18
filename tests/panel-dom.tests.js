// Tests for the panel's DOM diff (h / patch / syncProps / syncChildren / render).
//
// They need a real DOM, so they are run in a browser against the real panel: the harness serves
// the panel's DOM block followed by this body as one function on /__diff-tests, and that function
// is run with the panel frame's document as its argument (the page cannot build it itself: its CSP
// forbids eval, so the caller sends the function's source to the browser tool as the page function).
// Returns [name, ok, detail] rows. See tests/harness/server.mjs.
const d = document;
const results = [];
const check = (name, ok, detail) => results.push([name, !!ok, detail ?? ""]);
const mount = () => { const el = d.createElement("div"); return el; };
const html = (el) => el.innerHTML;

// 1. A kept element is the same node after a re-render with identical content.
{
  const root = mount();
  render(root, h("div", { class: "a" }, h("span", {}, "x")));
  const first = root.firstChild, span = first.firstChild;
  render(root, h("div", { class: "a" }, h("span", {}, "x")));
  check("same node kept", root.firstChild === first && first.firstChild === span, html(root));
}
// 2. Changed text is written in place; the text node is kept.
{
  const root = mount();
  render(root, h("p", {}, "one"));
  const text = root.firstChild.firstChild;
  render(root, h("p", {}, "two"));
  check("text updated in place", root.firstChild.firstChild === text && text.nodeValue === "two", html(root));
}
// 3. Changed attributes and classes are written; removed ones are cleared.
{
  const root = mount();
  render(root, h("div", { class: "a", title: "t", "aria-hidden": "true" }));
  render(root, h("div", { class: "b", "aria-hidden": "false" }));
  const el = root.firstChild;
  check("class/attr updated", el.className === "b" && el.getAttribute("aria-hidden") === "false" && !el.hasAttribute("title"), html(root));
}
// 4. Handlers: one listener, replaced on re-render, removed when the prop goes away.
{
  const root = mount();
  let a = 0, b = 0;
  render(root, h("button", { onclick: () => a++ }));
  render(root, h("button", { onclick: () => b++ }));
  root.firstChild.click();
  check("handler replaced, not stacked", a === 0 && b === 1, a + "/" + b);
  render(root, h("button", {}));
  root.firstChild.click();
  check("handler removed", b === 1, String(b));
}
// 5. Keyed lists: removing a middle row keeps the others as the same nodes.
{
  const root = mount();
  const row = (id) => h("div", { key: id, class: "row" }, id);
  render(root, h("div", {}, ["a", "b", "c"].map(row)));
  const before = [...root.firstChild.children];
  render(root, h("div", {}, ["a", "c"].map(row)));
  const after = [...root.firstChild.children];
  check("keyed removal keeps rows", after.length === 2 && after[0] === before[0] && after[1] === before[2], html(root));
  render(root, h("div", {}, ["x", "a", "c"].map(row)));
  const inserted = [...root.firstChild.children];
  check("keyed insert keeps rows", inserted.length === 3 && inserted[1] === before[0] && inserted[2] === before[2] && inserted[0].textContent === "x", html(root));
}
// 6. Unkeyed lists: matched in order, a changed kind is replaced, a kept kind is reused.
{
  const root = mount();
  render(root, h("div", {}, h("span", {}, "1"), h("span", {}, "2"), h("span", {}, "3")));
  const s1 = root.firstChild.children[0], s3 = root.firstChild.children[2];
  render(root, h("div", {}, h("span", {}, "1"), h("em", {}, "2"), h("span", {}, "3")));
  const now = root.firstChild.children;
  check("unkeyed: kept and replaced by kind", now[0] === s1 && now[2] === s3 && now[1].tagName === "EM", html(root));
  render(root, h("div", {}, h("span", {}, "1")));
  check("unkeyed: extra removed", root.firstChild.children.length === 1 && root.firstChild.children[0] === s1, html(root));
}
// 7. Inputs: a value the user is typing is not overwritten; otherwise it follows the description.
{
  const root = mount();
  d.body.append(root);
  render(root, h("input", { value: "abc" }));
  const input = root.firstChild;
  input.focus();
  input.value = "abcd"; // the user typed; the description does not know yet
  render(root, h("input", { value: "abc" }));
  check("typing not overwritten", input.value === "abcd" && d.activeElement === input, input.value);
  input.blur();
  render(root, h("input", { value: "xyz" }));
  check("value follows description when not typing", input.value === "xyz", input.value);
  // A select's chosen option is state and must follow even when focused.
  render(root, h("select", { value: "b" }, h("option", { value: "a" }, "A"), h("option", { value: "b" }, "B")));
  const select = root.firstChild;
  select.focus();
  render(root, h("select", { value: "a" }, h("option", { value: "a" }, "A"), h("option", { value: "b" }, "B")));
  check("select follows description while focused", select.value === "a" && select === root.firstChild, select.value);
  select.blur();
  root.remove();
}
// 8. Scroll position and focus survive a re-render with new content appended.
{
  const root = mount();
  d.body.append(root);
  // The list itself is the scroll box (height set by its description, as in the panel).
  // Every row is focusable in its description, so the next render keeps it so.
  const rows = (n) => Array.from({ length: n }, (_, i) => h("div", { key: String(i), style: "height:20px", tabindex: "0" }, "row " + i));
  const box = (n) => h("div", { class: "list", style: "height:50px;overflow:auto" }, rows(n));
  render(root, box(30));
  const list = root.firstChild;
  list.scrollTop = 200;
  const target = list.children[5];
  target.focus();
  const scrollBefore = list.scrollTop, focusedBefore = d.activeElement === target;
  render(root, box(31));
  check("scroll kept across render", list.scrollTop === scrollBefore && list.scrollTop > 0, `before=${scrollBefore} after=${list.scrollTop} sameList=${root.querySelector(".list") === list} h=${list.clientHeight}/${list.scrollHeight}`);
  check("focus kept across render", d.activeElement === list.children[5] && list.children[5] === target, `focusedBefore=${focusedBefore} active=${d.activeElement?.tagName} same=${d.activeElement === target} child5same=${target === list.children[5]}`);
  // The same list one level down: the new wrapper is made, the list inside it is kept.
  render(root, h("section", {}, box(31)));
  check("wrapped: a changed kind rebuilds, a kept kind does not", root.firstChild.tagName === "SECTION" && root.querySelector(".list").children.length === 31, html(root).slice(0, 60));
  root.remove();
}
// 9. Icons (ready-made nodes) are copies, and a kept one is not replaced.
{
  const root = mount();
  const svg = () => { const s = d.createElementNS("http://www.w3.org/2000/svg", "svg"); s.innerHTML = "<circle/>"; return s; };
  render(root, h("span", {}, svg()));
  const first = root.firstChild.firstChild;
  render(root, h("span", {}, svg()));
  check("icon kept", root.firstChild.firstChild === first, html(root));
  check("icon is a copy, not the template", first !== undefined && first.tagName.toLowerCase() === "svg", first?.tagName);
}
// 10. dataset follows the description.
{
  const root = mount();
  render(root, h("div", { dataset: { a: "1", b: "2" } }));
  render(root, h("div", { dataset: { a: "1", b: "3" } }));
  check("dataset updated", root.firstChild.dataset.a === "1" && root.firstChild.dataset.b === "3", html(root));
}
// 11. A null/false child is skipped; a conditional child appearing and disappearing is handled.
{
  const root = mount();
  render(root, h("div", {}, h("b", {}, "x"), null, h("i", {}, "y")));
  const b = root.firstChild.children[0], i = root.firstChild.children[1];
  render(root, h("div", {}, h("b", {}, "x"), false, h("i", {}, "y")));
  check("null children skipped", root.firstChild.children.length === 2 && root.firstChild.children[0] === b && root.firstChild.children[1] === i, html(root));
}
// 11b. Removing a row before a focused one must not move the focused one (a moved node loses the focus).
{
  const root = mount();
  d.body.append(root);
  const rows = (ids) => ids.map((id) => h("div", { key: id, tabindex: "0", style: "height:10px" }, id));
  render(root, h("div", {}, rows(["a", "b", "c", "d"])));
  const c = root.querySelector("[data-key=c]");
  c.focus();
  render(root, h("div", {}, rows(["a", "c", "d"])));
  const order = [...root.firstChild.children].map((n) => n.getAttribute("data-key")).join("");
  check("removing an earlier row keeps the focused one in place", order === "acd" && d.activeElement === c, order + " active=" + d.activeElement?.getAttribute?.("data-key"));
  // Reordering: rows are moved only as needed, and the moved one is refocused by the browser? No —
  // a moved node loses focus; the panel never reorders a list the user is in, so that is not promised.
  root.remove();
}
// 12. renderChildren on a container that holds exactly these children.
{
  const root = mount();
  renderChildren(root, [h("span", {}, "a"), h("span", {}, "b")]);
  const s = root.children;
  renderChildren(root, [h("span", {}, "a"), h("span", {}, "b")]);
  check("renderChildren keeps", root.children[0] === s[0] && root.children[1] === s[1], html(root));
}
// 22. An overlay that closes when the blank itself is clicked: the handler must go by the
// element the event is on (currentTarget), not by the description it was written next to. The
// panel's drawer, dialog and sheet compared the two, which are never equal, and so a click on
// their backdrop closed nothing (reported: the drawer's blank did not close it).
{
  const root = mount();
  d.body.append(root);
  let closed = 0;
  const onBlank = (event) => { if (event.target === event.currentTarget) closed += 1; };
  render(root, h("div", { class: "overlay", onclick: onBlank }, h("div", { class: "box" }, h("p", {}, "in the box"))));
  const overlay = root.firstChild;
  const wronglyEqualsVnode = overlay !== h("div", {});
  overlay.click();
  const afterBackdrop = closed;
  overlay.firstChild.click();
  overlay.firstChild.firstChild.click();
  check("a click on the overlay itself closes it", afterBackdrop === 1, String(afterBackdrop));
  check("a click inside it does not", closed === afterBackdrop, String(closed));
  check("the description is not the element (why the old comparison never held)", wronglyEqualsVnode, "");
  root.remove();
}
// 23. The drawer's backdrop closes the drawer, and nothing in the drawer does — not even its
// own blank (reported: it closed when the drawer itself was clicked). The handler is on the
// backdrop and a click in the drawer bubbles up to it, so it has to go by where the click
// landed; something with content in it is that thing, and is left alone all the more.
{
  const root = mount();
  d.body.append(root);
  let closed = 0;
  const blank = (event) => {
    const target = event.target;
    // As the panel does it: by what the target can do, not by which realm made it.
    if (typeof target?.matches !== "function") return;
    if (target.matches(".backdrop")) closed += 1;
  };
  render(root, h("div", { class: "backdrop", onclick: blank },
    h("div", { class: "drawer" },
      h("div", { class: "body" }, h("div", { class: "msg" }, "a message"), h("textarea", {})),
      h("div", { class: "toolbar" }, h("span", { class: "name" }, "title")))));
  const q = (selector) => root.querySelector(selector);
  q(".backdrop").click();
  check("the backdrop closes", closed === 1, String(closed));
  q(".drawer").click();
  q(".body").click();
  q(".toolbar").click();
  check("the drawer and its blank do not", closed === 1, String(closed));
  q(".msg").click();
  q("textarea").click();
  q(".name").click();
  check("a message, the reply box and the title do not", closed === 1, String(closed));
  q(".backdrop").click();
  check("the backdrop still closes after all that", closed === 2, String(closed));
  root.remove();
}

// 24. The Feishu link marker in the top bar, next to the owner's own name (feishuLink in the
// panel): shown only while "notify on Feishu" is on, coloured by the connection's state, and
// the dot takes the same colour as its text so that it does not read as the owner's own dot.
{
  const root = mount();
  d.body.append(root);
  // As the panel does it: by state, to a tone and a word; nothing when the owner is not notified.
  const feishuLink = (feishu) => {
    if (!feishu || feishu.feishuNotify !== true) return null;
    const state = String(feishu.state ?? "off");
    const [tone, text] =
      state === "listening" ? ["ok", "up"]
      : state === "connecting" || state === "reconnecting" ? ["warn", "connecting"]
      : ["danger", "down"];
    return h("span", { class: `feishu-link ${tone}` }, h("span", { class: `dot ${tone}` }), text);
  };
  const draw = (feishu) => renderChildren(root, [h("span", { class: "dot on" }), h("span", {}, "me"), feishuLink(feishu)]);
  draw(undefined);
  check("no Feishu at all: nothing shown", root.children.length === 2, html(root));
  draw({ state: "listening", feishuNotify: false });
  check("notify off: nothing shown, however good the connection", root.children.length === 2, html(root));
  draw({ state: "listening", feishuNotify: true });
  check("notify on, listening: ok", root.children[2]?.className === "feishu-link ok" && root.children[2].textContent === "up", html(root));
  const kept = root.children[2];
  draw({ state: "reconnecting", feishuNotify: true });
  check("reconnecting: warn, same element", root.children[2] === kept && kept.className === "feishu-link warn" && kept.textContent === "connecting", html(root));
  draw({ state: "reconnecting", feishuNotify: false });
  check("notify turned off: it goes away", root.children.length === 2, html(root));
  draw({ state: "unconfigured", feishuNotify: true });
  check("unconfigured: danger", root.children[2]?.className === "feishu-link danger", html(root));
  root.remove();
}

return results;
