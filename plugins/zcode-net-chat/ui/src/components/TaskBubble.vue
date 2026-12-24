<script setup>
// One task as a row of the chat. Which side it is on follows who sent it: what this machine
// sent is on the right, what the other party did is on the left. The bubble is the task —
// title, state, a line or two of what it asks, and what is new in it; clicking it opens the
// drawer, where its messages are and where to reply.
import { computed } from "vue";
import { state, openDrawer, openExecuteDialog, executionOf, canWithdraw, openSession } from "../lib/store.js";
import { t, clock } from "../lib/text.js";
import { threadOf, projectNameOf } from "../lib/conversations.js";
import Icon from "./Icon.vue";
import Avatar from "./Avatar.vue";

const props = defineProps({ entry: { type: Object, required: true } });

const task = computed(() => props.entry.task);
const mine = computed(() => props.entry.mine);
const who = computed(() => (mine.value ? (state.status?.identity?.name ?? "?") : (task.value.from?.name ?? "?")));

const INBOX_TAG = {
  new: ["stNew", "accent"], accepted: ["stAccepted", "accent"], starting: ["stStarting", "accent"], running: ["stRunning", "warn"],
  done: ["stDone", "ok"], failed: ["stFailed", "danger"], declined: ["stDeclined", ""], withdrawn: ["stWithdrawn", ""],
};
const OUTBOX_TAG = {
  sending: ["stSending", ""], delivered: ["stDelivered", "ok"], accepted: ["theirAccepted", "accent"], running: ["theirRunning", "warn"],
  done: ["theirDone", "ok"], failed: ["theirFailed", "danger"], declined: ["theirDeclined", "danger"], sendFailed: ["stSendFailed", "danger"],
  withdrawing: ["stWithdrawing", ""], withdrawn: ["stWithdrawn", ""],
};
/** "failed" means either "never delivered" or "the peer gave up"; the receipts tell them apart. */
const status = computed(() => (mine.value ? (task.value.status === "failed" && !task.value.receipts?.length ? "sendFailed" : task.value.status) : task.value.status));
const tag = computed(() => (mine.value ? OUTBOX_TAG : INBOX_TAG)[status.value] ?? null);

// What this machine added to a task it sent: the other side has it, so it is worth seeing on
// the card that the task is more than its first text.
const supplements = computed(() => (mine.value ? threadOf(task.value).filter((entry) => entry.from === "me" && entry.text).length : 0));
const withdrawn = computed(() => ["withdrawn", "withdrawing"].includes(task.value.status));

// A task the other side sent that has not been started offers "start" right on the bubble: that
// is what is usually wanted of it, and it opens the same project dialog the drawer does. A task
// sent from here that the other side has not taken on yet offers "take it back", which opens the
// drawer with its confirmation already out. Anything else offers to open the task.
const canStart = computed(() => !mine.value && (task.value.status === "new" || task.value.status === "accepted"));
const execute = computed(() => state.status?.capabilities?.execute === true);
const busy = computed(() => executionOf(props.entry.id).busy === true);
const projectName = computed(() => projectNameOf(task.value));
const hasNews = computed(() => props.entry.unseen > 0 || props.entry.openQuestions > 0);

function open() { openDrawer(props.entry.id); }
function onKeydown(event) {
  if (event.key === "Enter" || event.key === " ") { event.preventDefault(); open(); }
}
// The bubble opens the drawer on Enter; from a button inside it that key is the button's own.
function stop(event) { if (event.key === "Enter" || event.key === " ") event.stopPropagation(); }
function start(event) { event.stopPropagation(); openExecuteDialog(task.value); }
function withdraw(event) { event.stopPropagation(); state.withdraw.add(task.value.id); openDrawer(task.value.id); }
</script>

<template>
  <div :class="['msg', mine ? 'mine' : 'theirs']" :data-ts="entry.ts" :data-task="entry.id">
    <div class="msg-col">
      <!-- The avatar sits on the line above the bubble, to the left of the name. -->
      <div class="msg-meta">
        <Avatar :name="who" small />
        <span class="who">{{ mine ? t("self") : (task.from?.name ?? "") }}</span> · {{ clock(entry.ts) }}
      </div>
      <div :class="['bubble', 'task', { 'has-news': hasNews }]" role="button" tabindex="0" :title="t('openDrawer')" @click="open" @keydown="onKeydown">
        <div class="task-title">
          <Icon name="file" />
          <span v-if="projectName" class="tag project" :title="`${t('projectName')}：${projectName}`">{{ projectName }}</span>
          <span class="name">{{ task.payload.title ?? "" }}</span>
          <span v-if="tag" :class="['tag', tag[1]]">{{ t(tag[0]) }}</span>
        </div>
        <div v-if="task.payload.body" class="task-teaser">{{ task.payload.body }}</div>
        <div class="task-foot">
          <button v-if="mine && canWithdraw(task)" class="btn sm danger" :title="t('withdraw')" @click="withdraw" @keydown="stop">{{ t("withdraw") }}</button>
          <button v-if="canStart" class="btn primary sm" :disabled="busy || !execute" :title="execute ? '' : t('extensionHint')" @click="start" @keydown="stop">
            <Icon name="play" />{{ t("execute") }}
          </button>
          <span v-if="!canStart" class="task-open">{{ t("openDrawer") }}</span>
          <span v-if="entry.openQuestions || (supplements && !withdrawn) || entry.unseen" class="task-marks">
            <span v-if="entry.openQuestions" class="tag accent">{{ t("awaitingAnswer") }} {{ entry.openQuestions }}</span>
            <span v-if="supplements && !withdrawn" class="tag" :title="t('supplementHint')">{{ t("supplemented", { count: supplements }) }}</span>
            <span v-if="entry.unseen" class="pill hot">{{ entry.unseen }}</span>
          </span>
        </div>
      </div>
    </div>
  </div>
</template>
