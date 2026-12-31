// The panel's entry: the styles, the app on #app, and the handshake with the host. The toast
// element sits beside the app so that no re-render of a view ever touches it.
import { createApp, reactive } from "vue";
import App from "./App.vue";
import { boot } from "./lib/store.js";
import "./app.css";

const app = createApp(App);
// A render error unmounts the component that threw — silently, since the frame's console is
// nobody's. So every error is also told to the host page, where the development harness logs it
// (see tests/harness/server.mjs); a user's host ignores the message.
app.config.errorHandler = (error, instance, info) => {
  const where = instance?.$?.type?.__name ?? instance?.$?.type?.name ?? null;
  try {
    parent.postMessage({ source: "netchat-error", message: String(error?.message ?? error), stack: String(error?.stack ?? "").slice(0, 600), component: where, info }, "*");
  } catch {
    // Nothing more can be done: the host is not there to be told.
  }
};
app.mount("#app");

// For the development harness (tests/harness/server.mjs) and for debugging a running panel: the
// host page may ask for a snapshot of the panel's state, and may call its actions by name. The
// panel's frame is cross-origin to its host by design (sandbox without allow-same-origin), so
// this is the only way in from outside. It only answers the messages the harness sends.
import { state, openDrawer, closeDrawer, toggleTaskDetail, openEntry, currentConversation, conversations } from "./lib/store.js";
window.addEventListener("message", (event) => {
  if (event.source !== window.parent) return;
  const message = event.data;
  if (!message || message.netchatDebug !== true) return;
  try {
    if (message.action === "snapshot") {
      parent.postMessage({ netchatDebug: true, id: message.id, state: {
        drawer: state.drawer, drawerJustOpened: state.drawerJustOpened, conversation: state.conversation,
        executeDialog: state.executeDialog, settingsOpen: state.settingsOpen, booted: state.booted,
        openDetails: [...state.openDetails], inbox: state.inbox.length, outbox: state.outbox.length,
        active: document.activeElement?.tagName, activeKey: document.activeElement?.dataset?.focusKey ?? null,
        openEntry: openEntry.value ? { id: openEntry.value.id, mine: openEntry.value.mine } : null,
        currentKey: currentConversation.value?.key ?? null,
        convCount: conversations.value.length,
        taskIds: currentConversation.value?.tasks.map((e) => e.id) ?? [],
        drawerInDom: Boolean(document.querySelector(".drawer")),
        // The open task's thread as the panel sees it, for the harness to check what arrived.
        // Through JSON: the entries are reactive proxies, which postMessage cannot clone.
        thread: JSON.parse(JSON.stringify((openEntry.value?.task.thread ?? []).map((entry) => ({ id: entry.id, from: entry.from, text: entry.text, attachments: entry.attachments, fed: entry.fed })))),
        thumbs: document.querySelectorAll(".attach-thumb img").length,
        thumbNotes: [...document.querySelectorAll(".attach-note")].map((el) => el.textContent),
        // The "more" menus beside thread messages: how many, and where the first one is on screen.
        menuButtons: document.querySelectorAll(".msg-menu-btn").length,
        firstMenuRect: (() => { const r = document.querySelector(".msg-menu-btn")?.getBoundingClientRect(); return r ? { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width), h: Math.round(r.height) } : null; })(),
        messageMenu: state.messageMenu,
        toast: document.getElementById("toast")?.hidden ? null : document.getElementById("toast")?.textContent,
      } }, "*");
      return;
    }
    // `pickImage` hands the drawer what a file picker would have read (see readAttachmentFile), so the
    // harness can send a picture without a file chooser; it goes with the next message. `pasteImage`
    // fires a paste event carrying the picture at the reply box, as a real paste would (the
    // harness cannot reach the clipboard), so the paste path itself is what is tried.
    const actions = {
      openDrawer, closeDrawer, toggleTaskDetail,
      // `pickImage` hands the drawer what a file picker would have read (see readAttachmentFile):
      // one file or several, appended to the task's pending files.
      pickImage: (taskId, ...files) => {
        const key = `attach:${taskId}`;
        state.drafts.set(key, reactive([...(state.drafts.get(key) ?? []), ...files]));
        return state.drafts.get(key).length;
      },
      pasteImage: (dataBase64, mime = "image/png") => {
        const bytes = Uint8Array.from(atob(dataBase64), (char) => char.charCodeAt(0));
        const transfer = new DataTransfer();
        transfer.items.add(new File([bytes], "pasted.png", { type: mime }));
        const event = new ClipboardEvent("paste", { clipboardData: transfer, bubbles: true, cancelable: true });
        document.querySelector(".drawer .conv-input textarea")?.dispatchEvent(event);
        return event.defaultPrevented;
      },
      // `dropFile` fires the drag sequence a file manager would (enter, over, drop) carrying the
      // file at the drawer, so the drop path itself is what is tried. Returns what became of each.
      // With `enterOnly`, stops after dragover and reports (after the DOM has caught up) whether the
      // drawer is outlined and the hint shown — the state the owner sees while dragging.
      dropFile: async (files, enterOnly = false) => {
        const drawer = document.querySelector(".drawer");
        if (!drawer) return { dropped: false, why: "no drawer" };
        const transfer = new DataTransfer();
        for (const [dataBase64, name, mime] of Array.isArray(files?.[0]) ? files : [files]) {
          const bytes = Uint8Array.from(atob(dataBase64), (char) => char.charCodeAt(0));
          transfer.items.add(new File([bytes], name ?? "dropped.png", { type: mime ?? "image/png" }));
        }
        const fire = (type) => {
          const event = new DragEvent(type, { dataTransfer: transfer, bubbles: true, cancelable: true });
          drawer.dispatchEvent(event);
          return event.defaultPrevented;
        };
        const enter = fire("dragenter");
        const over = fire("dragover");
        if (enterOnly) {
          await new Promise((resolve) => setTimeout(resolve, 50));
          const state = { enterPrevented: enter, overPrevented: over, outlinedWhileDragging: drawer.classList.contains("drop-target"), hintShown: Boolean(drawer.querySelector(".drop-hint")) };
          fire("dragleave");
          return state;
        }
        const dropped = fire("drop");
        return { enterPrevented: enter, overPrevented: over, dropPrevented: dropped, droppedCount: transfer.files.length };
      },
    };
    const fn = actions[message.action];
    if (typeof fn !== "function") return;
    // An action may be async (the clipboard probe is); its answer is what it resolves with.
    Promise.resolve(fn(...(message.args ?? [])))
      .then((result) => parent.postMessage({ netchatDebug: true, id: message.id, result: result ?? null }, "*"))
      .catch((error) => parent.postMessage({ netchatDebug: true, id: message.id, error: String(error?.message ?? error) }, "*"));
  } catch (error) {
    parent.postMessage({ netchatDebug: true, id: message.id, error: String(error?.message ?? error) }, "*");
  }
});

void boot();
