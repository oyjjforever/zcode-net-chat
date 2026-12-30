<script setup>
// The "more" menu beside a thread message: what can be done with that one message. So far one
// thing — put it in front of the session doing the task. The menu is open for one message at a
// time (state.messageMenu); a click outside or Escape closes it (App's own listeners, as for
// the conversation menu).
import { computed } from "vue";
import { state, insertIntoSession, canInsertIntoSession } from "../lib/store.js";
import { t } from "../lib/text.js";
import Icon from "./Icon.vue";

const props = defineProps({ message: { type: Object, required: true }, task: { type: Object, required: true } });

const open = computed(() => state.messageMenu === props.message.id);
const canInsert = computed(() => canInsertIntoSession(props.task));

function toggle(event) {
  event.stopPropagation();
  state.messageMenu = open.value ? null : props.message.id;
}
// Escape is left to the drawer (TaskDrawer.onKeydown): the focus is often on the backdrop by
// then — a click on a disabled item puts it there — so the key would not pass through here.
async function insert() {
  state.messageMenu = null;
  await insertIntoSession(props.task, props.message);
}
</script>

<template>
  <div class="msg-menu-wrap" @click.stop>
    <button :class="['icon-btn', 'msg-menu-btn', { active: open }]" :title="t('messageMenu')" :aria-expanded="String(open)" aria-haspopup="true" @click="toggle">
      <Icon name="more" />
    </button>
    <div v-if="open" class="menu" role="menu">
      <button class="menu-item" role="menuitem" :disabled="!canInsert" :title="canInsert ? '' : t('insertUnavailableHint')" @click="insert">
        <Icon name="reply" />{{ t("insertIntoSession") }}
      </button>
    </div>
  </div>
</template>
