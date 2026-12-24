<script setup>
// The drawer: one task in full, with everything said about it. The task (what it asks, and what
// to do with it) sits on top; under it the thread — the messages the two sides exchanged about
// it and the receipts, oldest first — with the box to reply in at the bottom.
//
// The backdrop is the dark part around the drawer, and a click on it closes the drawer; a click
// in the drawer itself, blank or not, leaves it open (it used to close when the drawer was
// clicked). One handler, on the backdrop, since a click in the drawer bubbles up to it — so the
// handler goes by where the click landed. Escape closes it too.
import { computed, ref, watch, nextTick } from "vue";
import { state, closeDrawer, withDetail, toggleTaskDetail, loadDetail, sendThreadMessage, answerQuestion, executionOf, openExecuteDialog, declineItem, openSession, withdrawItem, resendItem, canWithdraw } from "../lib/store.js";
import { timelineOf } from "../lib/conversations.js";
import { t, clock, roleText, getLang } from "../lib/text.js";
import Icon from "./Icon.vue";
import Avatar from "./Avatar.vue";
import BoxResizer from "./BoxResizer.vue";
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
  if (event.key === "Escape") { event.preventDefault(); closeDrawer(); }
}

// ---- the thread: receipts and messages, each on the left or the right by who it came from.
const RECEIPT_LABEL = { accepted: "theirAccepted", started: "theirRunning", declined: "theirDeclined", failed: "theirFailed", done: "theirDone" };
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

async function onComposerKeydown(event) {
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    await send();
  }
}
async function send() {
  const ok = await sendThreadMessage(task.value);
  if (!ok) return;
  // Having written something, the newest message is what the user wants in view.
  threadStickToEnd = true;
  await nextTick();
  if (thread.value) thread.value.scrollTop = thread.value.scrollHeight;
  // The box was disabled while sending, which takes the focus off it; it goes back there.
  box.value?.focus();
}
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
    <div class="drawer" role="dialog" :aria-label="t('taskDetails')">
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
              <!-- A receipt is the other side's progress: one quiet line, not a bubble. -->
              <div v-else-if="row.item.type === 'receipt'" class="thread-event" :data-ts="row.item.ts">
                <time>{{ clock(row.item.ts) }}</time>
                <span>{{ (RECEIPT_LABEL[row.item.status] ? t(RECEIPT_LABEL[row.item.status]) : row.item.status) + (row.item.detail ? `：${row.item.detail}` : "") }}</span>
              </div>
              <div v-else :class="['msg', row.item.mine ? 'mine' : 'theirs']" :data-ts="row.item.ts" :data-msg="row.item.id">
                <div class="msg-col">
                  <div class="msg-meta">
                    <Avatar :name="row.item.mine ? (state.status?.identity?.name ?? '?') : (other?.name ?? '?')" small />
                    <span class="who">{{ row.item.mine ? t("self") : roleText(other) }}</span> · {{ clock(row.item.ts) }}
                  </div>
                  <div class="bubble">{{ row.item.text }}</div>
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
          <BoxResizer kind="thread" :box="box" />
          <textarea
            ref="box" v-model="draft" class="textarea" :style="height" :placeholder="t('threadPh')"
            :disabled="sending" :data-focus-key="`thread.${task.id}`" @keydown="onComposerKeydown"
          />
        </div>
      </div>
    </div>
  </div>
</template>
