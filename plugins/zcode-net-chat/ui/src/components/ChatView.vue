<script setup>
// The chat: the list of conversations on the left, the open one on the right (or in its place on
// a narrow panel), and over it the open task's drawer and the "start" dialog.
import { computed, ref, watch, nextTick } from "vue";
import { state, conversations, shownConversations, currentConversation, openEntry, executeItemOfDialog, openConversation, closeConversation, forgetAgent } from "../lib/store.js";
import { t, ago } from "../lib/text.js";
import Icon from "./Icon.vue";
import Avatar from "./Avatar.vue";
import TaskBubble from "./TaskBubble.vue";
import TaskDrawer from "./TaskDrawer.vue";
import ExecuteDialog from "./ExecuteDialog.vue";
import ConversationInput from "./ConversationInput.vue";
import { dayBreaks } from "../lib/daybreaks.js";

const all = conversations;
const shown = shownConversations;
const conversation = currentConversation;
const open = openEntry;
const starting = executeItemOfDialog;

// ---- the list's search
const query = computed({
  get: () => state.convQuery,
  set: (value) => { state.convQuery = value; },
});

// ---- scrolling: whether the task list is scrolled to its end. When it is, a new task is
// brought into view; when it is not, the owner is reading higher up and is left there.
const body = ref(null);
let stickToEnd = true;
function keepStick(event) {
  const el = event.target;
  stickToEnd = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
}
/** After sending a task, shows it: the list goes to its end and stays there. */
function scrollConversationToEnd() {
  stickToEnd = true;
  if (body.value) body.value.scrollTop = body.value.scrollHeight;
}

// The conversation shown changed: its list starts at its end.
watch(() => conversation.value?.key, async () => {
  stickToEnd = true;
  await nextTick();
  if (body.value) body.value.scrollTop = body.value.scrollHeight;
});
// New content arrived: follow it only when the list was at its end.
watch(() => conversation.value?.tasks, async () => {
  await nextTick();
  if (body.value && stickToEnd) body.value.scrollTop = body.value.scrollHeight;
}, { deep: true });

// The rows with a day marker before the first task of each day.
const rows = computed(() => dayBreaks(conversation.value?.tasks ?? [], (entry) => entry.ts, (entry) => entry.id));

const online = (key) => state.agents.find((entry) => entry.id === key.slice("peer:".length))?.online ?? false;
const agentOf = computed(() => state.agents.find((entry) => entry.id === conversation.value?.peer.id) ?? null);
const trust = computed(() => {
  const agent = agentOf.value;
  return !agent ? ["", t("notDiscovered")]
    : agent.trust === "team" ? ["ok", t("verified")]
    : agent.trust === "foreign" ? ["warn", t("unverified")]
    : ["", t("noKey")];
});
const menuOpen = computed(() => state.menuOpen === conversation.value?.key);

function toggleMenu(event) {
  event.stopPropagation();
  state.menuOpen = menuOpen.value ? null : conversation.value.key;
  state.forgetConfirm = null;
}
</script>

<template>
  <div :class="['chat', { 'in-conv': conversation }]">
    <div class="chat-list">
      <div class="toolbar">
        <label class="search">
          <Icon name="search" />
          <input v-model="query" :placeholder="t('searchConversation')" data-focus-key="conv-search" />
        </label>
      </div>
      <div class="chat-items">
        <template v-if="shown.length">
          <div
            v-for="row in shown" :key="row.key"
            :class="['row', 'click', 'conv-row', { selected: row.key === state.conversation, unread: row.unread }]"
            :data-conv="row.key"
            @click="openConversation(row.key)"
          >
            <Avatar :name="row.peer.name" />
            <div class="main">
              <div class="title">
                <span class="name">{{ row.peer.name }}</span>
                <span v-if="row.peer.role" class="tag role">{{ row.peer.role }}</span>
              </div>
              <div class="meta">{{ row.lastText || (row.fresh ? t("noTaskYetShort") : t("taskOf")) }}</div>
            </div>
            <div class="conv-side">
              <div v-if="row.lastTs" class="meta">{{ ago(row.lastTs) }}</div>
              <span v-if="row.openQuestions" class="tag accent">{{ t("awaitingAnswer") }} {{ row.openQuestions }}</span>
              <span v-if="row.unread" class="pill hot">{{ row.unread }}</span>
              <span v-else :class="['dot', { on: online(row.key) }]" />
            </div>
          </div>
        </template>
        <div v-else class="empty">
          <div><strong>{{ t(all.length ? "noMatchConversation" : "noOneTitle") }}</strong></div>
          <div v-if="!all.length" style="max-width:260px;margin:6px auto 0">{{ t("noOneBody") }}</div>
        </div>
      </div>
    </div>

    <div v-if="conversation" class="conv">
      <div class="conv-head">
        <!-- Back to the list, for a panel too narrow to show both: the list is hidden while
             a conversation is open, so the button has to live here, not in the list. -->
        <button class="icon-btn back-btn" :title="t('backToList')" :aria-label="t('backToList')" data-focus-key="conv-back" @click="closeConversation()"><Icon name="back" /></button>
        <Avatar :name="conversation.peer.name" small />
        <div class="title">
          <div class="name-row">
            <span class="name">{{ conversation.peer.name }}</span>
            <span v-if="conversation.peer.role" class="tag role">{{ conversation.peer.role }}</span>
          </div>
          <div class="meta">
            <span :class="['dot', 'inline', { on: agentOf?.online }]" /> {{ agentOf ? (agentOf.online ? t("online") : t("offline")) : t("notDiscovered") }}
            <!-- Where it is, which version it runs and how long a round trip to it took. -->
            <template v-if="agentOf?.host"> · {{ agentOf.host }}</template>
            <template v-if="agentOf?.version"> · v{{ agentOf.version }}</template>
            <template v-if="agentOf?.rtt != null"> · {{ agentOf.rtt }} ms</template>
            <span v-if="agentOf" :class="['tag', trust[0]]">{{ trust[1] }}</span>
          </div>
        </div>
        <div class="conv-menu-wrap">
          <button :class="['icon-btn', { active: menuOpen }]" :title="t('convMenu')" :aria-expanded="String(menuOpen)" aria-haspopup="true" data-focus-key="conv-menu" @click="toggleMenu">
            <Icon name="more" />
          </button>
          <!-- What can be done to a conversation as a whole: take the party off the list. -->
          <!-- The menu stops clicks here: an item replaces the button that was clicked (v-if/v-else),
               and a click bubbling from a node already off the document reaches the app's own
               listener looking like a click outside the menu, which closed it before the confirm
               item could show (reported: "移除这个 Agent" did nothing). -->
          <div v-if="menuOpen" class="menu" role="menu" data-focus-key="conv-menu-items" @click.stop>
            <button v-if="state.forgetConfirm === conversation.peer.id" class="menu-item danger" role="menuitem" data-focus-key="conv-menu-confirm" @click="forgetAgent(conversation)">
              {{ t("confirmForgetShort") }}
            </button>
            <button v-else class="menu-item danger" role="menuitem" :title="agentOf ? (agentOf.online ? t('forgetOnlineHint') : t('confirmForget')) : t('confirmForget')" @click="state.forgetConfirm = conversation.peer.id">
              <Icon name="trash" />{{ t("removeAgent") }}
            </button>
          </div>
        </div>
      </div>
      <div ref="body" class="conv-body" data-focus-key="conv-body" @scroll="keepStick">
        <template v-if="conversation.tasks.length">
          <template v-for="row in rows" :key="row.key">
            <div v-if="row.day" class="day">{{ row.label }}</div>
            <TaskBubble v-else :entry="row.item" />
          </template>
        </template>
        <div v-else class="empty conv-empty">
          <div>{{ t("emptyConversation") }}</div>
          <div class="small muted">{{ t("emptyConversationHint") }}</div>
        </div>
      </div>
      <ConversationInput :conversation="conversation" @sent="scrollConversationToEnd" />
    </div>

    <!-- Last, so that the two columns before it keep their place in the DOM order. -->
    <TaskDrawer v-if="open" :entry="open" :conversation="conversation" />
    <ExecuteDialog v-if="starting" :item="starting" />
  </div>
</template>
