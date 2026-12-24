<script setup>
// The bar above a box that sets how tall the box is, by dragging or with the arrow keys.
// The bar is the box's top edge, so dragging up makes the box taller and down makes it
// shorter. The box is resized straight away while dragging (its style, so no re-render is
// needed for the pointer to follow); the value is remembered in the store when the drag ends,
// and the box's description carries it from then on.
import { ref } from "vue";
import { state } from "../lib/store.js";
import { t } from "../lib/text.js";

const props = defineProps({
  kind: { type: String, required: true }, // "task" | "thread"
  box: { type: Object, default: null }, // the textarea's element, once it is mounted
});

// The box starts at the stylesheet's height and can be dragged taller, not shorter: the least
// it can be is what it was before it was touched.
const BOX_MIN = { task: 66, thread: 78 };
const BOX_MAX = 480;
const min = () => BOX_MIN[props.kind];
const max = () => Math.max(min(), Math.min(BOX_MAX, Math.floor(window.innerHeight * 0.6)));

const bar = ref(null);
let startY = 0, startHeight = 0;

function onPointerDown(event) {
  if (event.button !== 0 || !props.box) return;
  event.preventDefault();
  startY = event.clientY;
  startHeight = props.box.getBoundingClientRect().height;
  bar.value.classList.add("dragging");
  bar.value.closest(".chat")?.classList.add("resizing");
  bar.value.setPointerCapture?.(event.pointerId);
  bar.value.addEventListener("pointermove", onMove);
  bar.value.addEventListener("pointerup", onUp);
  bar.value.addEventListener("pointercancel", onUp);
}
function onMove(moved) {
  props.box.style.height = `${Math.round(Math.min(max(), Math.max(min(), startHeight - (moved.clientY - startY))))}px`;
}
function onUp() {
  bar.value.removeEventListener("pointermove", onMove);
  bar.value.removeEventListener("pointerup", onUp);
  bar.value.removeEventListener("pointercancel", onUp);
  bar.value.classList.remove("dragging");
  bar.value.closest(".chat")?.classList.remove("resizing");
  state.inputHeights.set(props.kind, Math.round(props.box.getBoundingClientRect().height));
}
function onKeydown(event) {
  const step = event.shiftKey ? 40 : 10;
  const delta = event.key === "ArrowUp" ? step : event.key === "ArrowDown" ? -step : 0;
  if (!delta || !props.box) return;
  event.preventDefault();
  const height = Math.round(Math.min(max(), Math.max(min(), props.box.getBoundingClientRect().height + delta)));
  props.box.style.height = `${height}px`;
  state.inputHeights.set(props.kind, height);
}
// A double-click puts the box back to its default height.
function onDblclick() {
  state.inputHeights.delete(props.kind);
  if (props.box) props.box.style.height = "";
}
</script>

<template>
  <div
    ref="bar" class="box-resizer" role="separator" aria-orientation="horizontal" tabindex="0"
    :title="t('resizeBox')" :aria-label="t('resizeBox')"
    @pointerdown="onPointerDown" @keydown="onKeydown" @dblclick="onDblclick"
  />
</template>
