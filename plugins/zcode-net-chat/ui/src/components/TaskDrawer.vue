<script setup>
// The drawer: one task in full, with everything said about it. The task (what it asks, and what
// to do with it) sits on top; under it the thread — the messages the two sides exchanged about
// it and the receipts, oldest first — with the box to reply in at the bottom.
//
// The backdrop is the dark part around the drawer, and a click on it closes the drawer; a click
// in the drawer itself, blank or not, leaves it open (it used to close when the drawer was
// clicked). One handler, on the backdrop, since a click in the drawer bubbles up to it — so the
// handler goes by where the click landed. Escape closes it too.
import { computed, reactive, ref, watch, nextTick } from "vue";
import { state, closeDrawer, withDetail, toggleTaskDetail, loadDetail, sendThreadMessage, answerQuestion, executionOf, openExecuteDialog, declineItem, openSession, withdrawItem, resendItem, canWithdraw, readAttachmentFile, isImageAttachment, MAX_ATTACHMENTS_PER_MESSAGE } from "../lib/store.js";
import { toast } from "../lib/toast.js";
import { timelineOf } from "../lib/conversations.js";
import { t, clock, roleText, getLang, explain } from "../lib/text.js";
import Icon from "./Icon.vue";
import Avatar from "./Avatar.vue";
import BoxResizer from "./BoxResizer.vue";
import AttachmentCard from "./AttachmentCard.vue";
import ThreadMessageMenu from "./ThreadMessageMenu.vue";
import { dayBreaks } from "../lib/daybreaks.js";

const props = defineProps({ entry: { type: Object, required: true }, conversation: { type: Object, default: null } });

const task = computed(() => props.entry.task);
const inbox = computed(() => !props.entry.mine);
const item = computed(() => withDetail(task.value));
const detailOpen = computed(() => state.openDetails.has(`task:${item.value.id}`));

// ---- the drawer takes the focus when it opens, so Escape closes it from wherever the owner
// then tabs to; the flag is cleared the moment it has it (checked on every render instead, it
// took the focus off whatever was being typed each time a message arrived).
const backdrop = ref(null);
const thread = ref(null);
const box = ref(null);
let threadStickToEnd = true;
function keepThreadStick(event) {
  const el = event.target;
  threadStickToEnd = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
}
watch(() => state.drawer, async (id) => {
  if (id !== task.value.id) return;
  await nextTick();
  if (state.drawerJustOpened) {
    state.drawerJustOpened = false;
    backdrop.value?.focus();
    threadStickToEnd = true;
  }
  if (thread.value && threadStickToEnd) thread.value.scrollTop = thread.value.scrollHeight;
}, { immediate: true, flush: "post" });
// New messages: follow them only when the thread was at its end.
watch(() => state.detail.get(task.value.id)?.messages?.length, async () => {
  await nextTick();
  if (thread.value && threadStickToEnd) thread.value.scrollTop = thread.value.scrollHeight;
});

function onBackdrop(event) {
  // Asked of the element itself rather than through instanceof: what matters is that it can be
  // matched, not which realm constructed it.
  if (typeof event.target?.matches !== "function") return;
  if (event.target.matches(".drawer-backdrop")) closeDrawer();
}
function onKeydown(event) {
  if (event.key !== "Escape") return;
  // A message's menu that is open takes the Escape and only the menu: the drawer stays. The
  // backdrop is where the focus falls when a disabled item is clicked, so the key arrives here
  // first and the menu cannot intercept it (see ThreadMessageMenu).
  if (state.messageMenu) { event.preventDefault(); state.messageMenu = null; return; }
  event.preventDefault();
  closeDrawer();
}

// ---- the thread: receipts and messages, each on the left or the right by who it came from.
const RECEIPT_LABEL = { accepted: "theirAccepted", started: "theirRunning", declined: "theirDeclined", failed: "theirFailed", done: "theirDone" };
// The tag's colour, as the chat bubble colours the same states (see OUTBOX_TAG in TaskBubble).
const RECEIPT_TONE = { accepted: "accent", started: "warn", declined: "danger", failed: "danger", done: "ok" };
const rows = computed(() => {
  // The task itself is already written out above; the thread starts from what followed it.
  const items = timelineOf(props.entry).filter((entry) => entry.type !== "task");
  return dayBreaks(items, (entry) => entry.ts, (entry) => entry.id);
});
const other = computed(() => (props.entry.mine ? task.value.to : task.value.from));
const busy = computed(() => executionOf(task.value.id).busy === true);

/** What follows a message that offered choices: how it was answered, or the choices to pick from. */
function choicesOf(message) {
  if (!message.options.length) return null;
  if (message.answer) return "answered";
  if (message.mine) return "waiting";
  return "pick";
}

// ---- the reply box
const draftKey = computed(() => `thread:${task.value.id}`);
const draft = computed({
  get: () => state.drafts.get(draftKey.value) ?? "",
  set: (value) => state.drafts.set(draftKey.value, value),
});
const sending = computed(() => state.sendingThread === `thread.${task.value.id}`);
const height = computed(() => (state.inputHeights.get("thread") ? `height: ${state.inputHeights.get("thread")}px` : null));
// On a task this machine sent, what goes in here adds to or corrects the request; a word above
// the box says so, since the thread reads like a chat otherwise.
const supplement = computed(() => props.entry.mine === true && !["withdrawn", "withdrawing", "declined"].includes(task.value.status));

// ---- the files to go with the message, if any: kept per task while the drawer is open, shown
// as previews above the box, sent with the message (sendThreadMessage). A message carries at
// most MAX_ATTACHMENTS_PER_MESSAGE of them (the service's limit); picking, pasting or dropping
// more than there is room for takes what fits and says so.
const pendingKey = computed(() => `attach:${task.value.id}`);
const pendingFiles = computed(() => state.drafts.get(pendingKey.value) ?? []);
const fileInput = ref(null);
function pickImage() { fileInput.value?.click(); }
function setPending(files) {
  state.drafts.set(pendingKey.value, reactive(files));
}
/** Reads each file and adds it to the message's files; a bad one is said and left out, and so is one past the limit. */
async function keepFiles(files) {
  const kept = [...pendingFiles.value];
  let room = MAX_ATTACHMENTS_PER_MESSAGE - kept.length;
  let over = 0;
  for (const file of files) {
    if (room <= 0) { over += 1; continue; }
    try {
      kept.push(await readAttachmentFile(file));
      room -= 1;
    } catch (error) {
      toast(error?.message ? explain(error) : t("attachUnreadable"), true);
    }
  }
  if (over) toast(t("attachTooMany", { max: MAX_ATTACHMENTS_PER_MESSAGE }), true);
  setPending(kept);
}
async function onPicked(event) {
  const files = [...(event.target.files ?? [])];
  // So the same file can be picked again after being removed.
  event.target.value = "";
  if (files.length) await keepFiles(files);
}
const previewOf = (file) => (isImageAttachment(file) ? `data:${file.mime};base64,${file.dataBase64}` : null);
const extOf = (file) => (String(file?.name ?? "").split(".").at(-1) || "").toUpperCase().slice(0, 6);
// A picture pasted into the reply box (a screenshot from the clipboard) goes with the message
// instead of into the text; text pasted as usual is left to the box.
function onPaste(event) {
  const image = [...(event.clipboardData?.items ?? [])].find((item) => item.kind === "file" && item.type.startsWith("image/"));
  if (!image) return;
  const file = image.getAsFile();
  if (!file) return;
  event.preventDefault();
  void keepFiles([file]);
}
function removePending(index) {
  const kept = [...pendingFiles.value];
  kept.splice(index, 1);
  setPending(kept);
}

// ---- files dragged in from the file manager go with the message, wherever they are dropped in
// the drawer. The browser would otherwise open them in the frame, so dragover is stopped on the
// drawer whatever it carries; the drop itself is taken only when it carries files, and takes
// as many as there is room for.
const dragging = ref(false);
let dragDepth = 0;
function onDragEnter(event) {
  if (![...(event.dataTransfer?.types ?? [])].includes("Files")) return;
  event.preventDefault();
  dragDepth += 1;
  dragging.value = true;
}
function onDragOver(event) {
  // Without this the drop never fires: the default for a file dragged into a page is to navigate.
  if ([...(event.dataTransfer?.types ?? [])].includes("Files")) event.preventDefault();
}
function onDragLeave() {
  dragDepth = Math.max(0, dragDepth - 1);
  if (dragDepth === 0) dragging.value = false;
}
function onDrop(event) {
  dragDepth = 0;
  dragging.value = false;
  const files = [...(event.dataTransfer?.files ?? [])];
  if (!files.length) return;
  event.preventDefault();
  void keepFiles(files);
}

async function onComposerKeydown(event) {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    await send();
  }
}
async function send() {
  const files = [...pendingFiles.value];
  const ok = await sendThreadMessage(task.value, { attachments: files });
  if (!ok) return;
  state.drafts.delete(pendingKey.value);
  // Having written something, the newest message is what the user wants in view.
  threadStickToEnd = true;
  await nextTick();
  if (thread.value) thread.value.scrollTop = thread.value.scrollHeight;
  // The box was disabled while sending, which takes the focus off it; it goes back there.
  box.value?.focus();
}
function showImage({ file, dataUrl }) { state.lightbox = { file, dataUrl }; }
async function answer(message, option) {
  await answerQuestion(task.value, option, message.id);
  threadStickToEnd = true;
  await nextTick();
  if (thread.value) thread.value.scrollTop = thread.value.scrollHeight;
}

// ---- details: the transcript of the session the task was sent from
const detail = computed(() => state.detail.get(item.value.id));
async function onToggleTranscript(event) {
  if (!event.target.open) state.openDetails.delete(item.value.id);
  else {
    state.openDetails.add(item.value.id);
    const entry = detail.value;
    if (entry && !entry.loading && entry.messages.length < entry.total) await loadDetail(item.value.id, inbox.value ? "inbox" : "outbox", entry.messages.length);
  }
}
const zh = () => getLang() === "zh";
function transcriptText(messages) {
  const speaker = (role) => (role === "user" ? (zh() ? "用户" : "user") : zh() ? "助手" : "assistant");
  return messages.map((m) => `[${speaker(m.role)}]\n${m.text}`).join("\n\n---\n\n");
}

// ---- what can be done
const capabilities = computed(() => state.status?.capabilities ?? {});
const open_ = computed(() => item.value.status === "new" || item.value.status === "accepted");
const declining = computed(() => state.decline.has(item.value.id));
const withdrawing = computed(() => state.withdraw.has(item.value.id));
const declineKey = computed(() => `decline:${item.value.id}`);
const declineText = computed({
  get: () => state.drafts.get(declineKey.value) ?? "",
  set: (value) => state.drafts.set(declineKey.value, value),
});
const withdrawKey = computed(() => `withdraw:${item.value.id}`);
const withdrawText = computed({
  get: () => state.drafts.get(withdrawKey.value) ?? "",
  set: (value) => state.drafts.set(withdrawKey.value, value),
});

const payload = computed(() => item.value.payload ?? {});
const projectName_ = computed(() => (item.value.projectName ?? payload.value.projectName ?? "").toString().trim());
const runWith = computed(() => [item.value.reusedSession ? `${t("ranInSession")}：${item.value.sessionTitle}` : item.value.project?.title, item.value.model].filter(Boolean).join(" · "));
const foldable = computed(() => Boolean(payload.value.body || payload.value.workspaceHint || projectName_.value) || Boolean(runWith.value) || Boolean(payload.value.session) || Boolean(item.value.error || item.value.result));
</script>

<template>
  <div ref="backdrop" class="drawer-backdrop" tabindex="-1" @click="onBackdrop" @keydown="onKeydown">
    <div
      class="drawer" role="dialog" :aria-label="t('taskDetails')" :class="{ 'drop-target': dragging }"
      @dragenter="onDragEnter" @dragover="onDragOver" @dragleave="onDragLeave" @drop="onDrop"
    >
      <!-- A file dragged in: the drawer says so, and letting go anywhere in it attaches the file. -->
      <div v-if="dragging" class="drop-hint">{{ t("attachDrop") }}</div>
      <div class="toolbar">
        <div class="title"><Icon name="file" /><span class="name">{{ task.payload.title ?? "" }}</span></div>
        <span class="spacer" />
        <button class="icon-btn" :title="t('close')" @click="closeDrawer()"><Icon name="x" /></button>
      </div>

      <div class="drawer-task">
        <!-- What can be done comes first, above the text: a long request must not push the
             buttons off the bottom of a part that is capped at 40% of the drawer. -->
        <template v-if="inbox">
          <div class="actions">
            <button v-if="open_" class="btn primary" :disabled="busy || !capabilities.execute" :title="capabilities.execute ? '' : t('extensionHint')" @click="openExecuteDialog(task)">
              <Icon name="play" />{{ busy ? t("executing") : t("execute") }}
            </button>
            <button v-if="open_ && !declining" class="btn danger" :disabled="busy" @click="state.decline.add(item.id)">{{ t("decline") }}</button>
            <button v-if="item.sessionId" class="btn" @click="openSession(item.sessionId)"><Icon name="external" />{{ t("openSession") }}</button>
          </div>
          <div v-if="declining" class="stack">
            <textarea v-model="declineText" class="textarea" style="min-height:56px" :placeholder="t('declinePh')" :data-focus-key="`decline.${item.id}`" />
            <div class="actions">
              <button class="btn danger" :disabled="busy" @click="declineItem(item)">{{ t("confirmDecline") }}</button>
              <button class="btn" @click="state.decline.delete(item.id)">{{ t("cancel") }}</button>
            </div>
          </div>
          <!-- Nothing to press while it runs: when the work is finished the session reports it
               itself (net_chat_respond with done or failed), and the result shows under the task. -->
          <div v-if="item.status === 'running'" class="small muted">{{ t("runningHint") }}</div>
        </template>
        <template v-else-if="item.status === 'failed' || item.originSessionId || canWithdraw(item)">
          <div class="actions">
            <button v-if="canWithdraw(item) && !withdrawing" class="btn danger" @click="state.withdraw.add(item.id)">{{ t("withdraw") }}</button>
            <button v-if="item.status === 'failed'" class="btn" @click="resendItem(item)">{{ t("resend") }}</button>
            <button v-if="item.originSessionId" class="btn" @click="openSession(item.originSessionId)"><Icon name="external" />{{ t("openSession") }}</button>
          </div>
          <div v-if="withdrawing && canWithdraw(item)" class="stack">
            <div class="small muted">{{ t("withdrawHint") }}</div>
            <textarea v-model="withdrawText" class="textarea" style="min-height:56px" :placeholder="t('withdrawNotePh')" :data-focus-key="`withdraw.${item.id}`" />
            <div class="actions">
              <button class="btn danger" @click="withdrawItem(item)">{{ t("withdrawConfirm") }}</button>
              <button class="btn" @click="state.withdraw.delete(item.id)">{{ t("cancel") }}</button>
            </div>
          </div>
        </template>

        <!-- The thread below is what the drawer is opened for; the request and its outcome are
             folded up until the owner asks to see them. Remembered per task. -->
        <div class="task-head">
          <div class="meta">{{ inbox ? `${t("self")} ← ${roleText(item.from)}` : `${t("self")} → ${roleText(item.to)}` }} · {{ clock(item.ts) }}</div>
          <button v-if="foldable" class="btn sm task-toggle" :aria-expanded="String(detailOpen)" :data-focus-key="`task-toggle.${item.id}`" @click="toggleTaskDetail(item.id)">
            <Icon :name="detailOpen ? 'up' : 'down'" />{{ t(detailOpen ? "taskFold" : "taskUnfold") }}
          </button>
        </div>
        <template v-if="detailOpen">
          <div v-if="payload.body" class="pre">{{ payload.body }}</div>
          <div v-if="projectName_" class="meta">{{ t("projectName") }}：{{ projectName_ }}</div>
          <div v-if="payload.workspaceHint" class="meta">{{ t("projectHint") }}：{{ payload.workspaceHint }}</div>
          <div v-if="runWith" class="meta">{{ t("ranWith") }}：{{ runWith }}</div>
          <details v-if="payload.session" :open="state.openDetails.has(item.id)" @toggle="onToggleTranscript">
            <summary>{{ t("attachedSession") }} · {{ payload.session.messageCount }}{{ zh() ? "条" : "" }}{{ payload.session.truncated ? t("truncated") : "" }}{{ payload.session.title ? ` · ${payload.session.title}` : "" }}</summary>
            <div v-if="detail">
              <div v-if="detail.error" class="notice danger">{{ detail.error }}</div>
              <div v-if="detail.messages.length" class="transcript">{{ transcriptText(detail.messages) }}</div>
              <button v-if="detail.messages.length < detail.total" class="btn sm" :disabled="detail.loading" @click="loadDetail(item.id, inbox ? 'inbox' : 'outbox', detail.messages.length)">{{ t("loadMore") }}</button>
            </div>
          </details>
          <div v-if="item.error" class="notice danger">{{ item.error }}</div>
          <div v-if="item.result" class="pre">{{ t(item.status === "failed" ? "resultFailed" : "resultDone") }}：{{ item.result }}</div>
        </template>
      </div>

      <div class="drawer-thread">
        <div class="thread-head">{{ t("threadTitle") }}</div>
        <div ref="thread" class="thread-body" data-focus-key="thread-body" @scroll="keepThreadStick">
          <template v-if="rows.length">
            <template v-for="row in rows" :key="row.key">
              <div v-if="row.day" class="day">{{ row.label }}</div>
              <!-- A receipt is the other side's progress on work sent from here (taken on, done,
                   declined…): a bubble like any message of theirs, with a status tag on it. It is
                   theirs by definition — receipts exist only on a task this machine sent. -->
              <div v-else-if="row.item.type === 'receipt'" class="msg theirs receipt" :data-ts="row.item.ts">
                <div class="msg-col">
                  <div class="msg-meta">
                    <Avatar :name="other?.name ?? '?'" small />
                    <span class="who">{{ roleText(other) }}</span> · {{ clock(row.item.ts) }}
                    <ThreadMessageMenu :message="row.item" :task="task" />
                  </div>
                  <div class="bubble receipt">
                    <span :class="['tag', RECEIPT_TONE[row.item.status] ?? '']">{{ RECEIPT_LABEL[row.item.status] ? t(RECEIPT_LABEL[row.item.status]) : row.item.status }}</span>
                    <span v-if="row.item.detail" class="receipt-detail">{{ row.item.detail }}</span>
                  </div>
                </div>
              </div>
              <div v-else :class="['msg', row.item.mine ? 'mine' : 'theirs']" :data-ts="row.item.ts" :data-msg="row.item.id">
                <div class="msg-col">
                  <div class="msg-meta">
                    <Avatar :name="row.item.mine ? (state.status?.identity?.name ?? '?') : (other?.name ?? '?')" small />
                    <span class="who">{{ row.item.mine ? t("self") : roleText(other) }}</span> · {{ clock(row.item.ts) }}
                    <!-- What can be done with this one message; shown when the row is hovered or focused. -->
                    <ThreadMessageMenu :message="row.item" :task="task" />
                  </div>
                  <!-- The text, if any; a message that is only a picture has none. -->
                  <div v-if="row.item.text" class="bubble">{{ row.item.text }}</div>
                  <!-- Files by reference: each a thumbnail that opens large; one this machine
                       could not fetch says so instead of showing nothing. -->
                  <div v-if="row.item.attachments?.length" class="attach-list">
                    <AttachmentCard v-for="file in row.item.attachments" :key="file.id" :file="file" @open="showImage" />
                  </div>
                  <template v-if="choicesOf(row.item) === 'answered'">
                    <div class="chips">
                      <span v-for="option in row.item.options" :key="option" :class="['chip', { chosen: option === row.item.answer.text }]">{{ option }}</span>
                    </div>
                    <div class="small muted">{{ t("answered") }}：{{ row.item.answer.text }}</div>
                  </template>
                  <template v-else-if="choicesOf(row.item) === 'waiting'">
                    <div class="chips"><span v-for="option in row.item.options" :key="option" class="chip">{{ option }}</span></div>
                    <div class="small muted">{{ t("awaitingAnswer") }}…</div>
                  </template>
                  <template v-else-if="choicesOf(row.item) === 'pick'">
                    <div class="small muted">{{ t("pleaseChoose") }}</div>
                    <div class="chips">
                      <button v-for="option in row.item.options" :key="option" class="chip" :disabled="busy" @click="answer(row.item, option)">{{ option }}</button>
                    </div>
                  </template>
                  <div v-if="row.item.failed" class="notice danger">{{ row.item.error ?? t("stSendFailed") }}</div>
                </div>
              </div>
            </template>
          </template>
          <div v-else class="empty small">{{ t("threadEmpty") }}</div>
        </div>
        <div class="conv-input drawer-input">
          <div v-if="supplement" class="small muted" style="padding:6px 12px 0">{{ t("supplementHint") }}</div>
          <!-- The image picked to go with the message, and the way to pick one. -->
          <div class="attach-bar">
            <button type="button" class="btn sm" :disabled="sending" :title="t('attachFileHint')" @click="pickImage"><Icon name="file" />{{ t("attachFile") }}</button>
            <input ref="fileInput" type="file" multiple hidden @change="onPicked">
            <!-- One chip per file to go with the message; each can be taken back on its own. -->
            <div v-for="(file, index) in pendingFiles" :key="`${file.name}:${index}`" class="attach-preview">
              <img v-if="previewOf(file)" :src="previewOf(file)" :alt="file.name">
              <span v-else class="attach-preview-ext">{{ extOf(file) }}</span>
              <span class="name">{{ file.name }}</span>
              <button type="button" class="icon-btn" :title="t('attachRemove')" @click="removePending(index)"><Icon name="x" /></button>
            </div>
          </div>
          <BoxResizer kind="thread" :box="box" />
          <textarea
            ref="box" v-model="draft" class="textarea" :style="height" :placeholder="t('threadPh')"
            :disabled="sending" :data-focus-key="`thread.${task.id}`" @keydown="onComposerKeydown" @paste="onPaste"
          />
        </div>
      </div>
    </div>
  </div>
</template>
