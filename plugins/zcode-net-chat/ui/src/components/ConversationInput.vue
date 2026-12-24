<script setup>
// The bottom of a conversation: one box, for a task. The task's title is made from its first
// line; nothing else is asked for. What is said about a task is typed in the task's drawer.
import { ref, computed, nextTick } from "vue";
import { state, taskDraft, sendTaskFromConversation } from "../lib/store.js";
import { t } from "../lib/text.js";
import BoxResizer from "./BoxResizer.vue";

const props = defineProps({ conversation: { type: Object, required: true } });
const emit = defineEmits(["sent"]);

const draft = computed(() => taskDraft(props.conversation));
const box = ref(null);
const resizer = ref(null);

// The box's remembered height, as the stylesheet's default when there is none.
const height = computed(() => (state.inputHeights.get("task") ? `height: ${state.inputHeights.get("task")}px` : null));

// Typing only stores the text. The box shows the stored text through v-model, so a re-render
// (a message arriving) puts back exactly what was typed, with the caret where it was.
const text = computed({
  get: () => draft.value.text,
  set: (value) => { draft.value.text = value; },
});

async function onKeydown(event) {
  // Enter sends, Shift+Enter makes a new line, as in the chat apps people are used to.
  if (event.key === "Enter" && !event.shiftKey && !event.isComposing) {
    event.preventDefault();
    if (draft.value.text.trim() && !draft.value.busy) await send();
  }
}

async function send() {
  const ok = await sendTaskFromConversation(props.conversation);
  if (ok) emit("sent");
  // The box was disabled while sending, which takes the focus off it; it goes back there,
  // so the next task should not need a click.
  await nextTick();
  box.value?.focus();
}
</script>

<template>
  <div class="conv-input">
    <div v-if="conversation.fresh" class="notice">{{ t("firstTaskHint") }}</div>
    <BoxResizer ref="resizer" kind="task" :box="box" />
    <textarea
      ref="box" v-model="text" class="textarea" :placeholder="t('taskTextPh')" :style="height"
      :disabled="draft.busy" data-focus-key="task.text" @keydown="onKeydown"
    />
  </div>
</template>
