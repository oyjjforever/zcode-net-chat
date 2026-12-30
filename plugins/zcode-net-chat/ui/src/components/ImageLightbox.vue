<script setup>
// An image shown large over everything: the picture, and the way to close it — by a click on
// the dark, by Escape, or by the button. Sits above the drawer and the "start" dialog, below
// the toast. (Copying the picture was tried and taken out: in the sandboxed frame the clipboard
// takes neither a bitmap nor, usefully, anything else.)
import { onMounted, onBeforeUnmount } from "vue";
import { state } from "../lib/store.js";
import { t } from "../lib/text.js";
import Icon from "./Icon.vue";

const props = defineProps({ file: { type: Object, required: true }, dataUrl: { type: String, required: true } });

function close() { state.lightbox = null; }
function onKeydown(event) { if (event.key === "Escape") { event.preventDefault(); close(); } }
function onBackdrop(event) { if (event.target === event.currentTarget) close(); }

onMounted(() => document.addEventListener("keydown", onKeydown));
onBeforeUnmount(() => document.removeEventListener("keydown", onKeydown));
</script>

<template>
  <div class="lightbox" role="dialog" :aria-label="file.name" @click="onBackdrop">
    <img :src="dataUrl" :alt="file.name" @click.stop>
    <div class="lightbox-bar">
      <span class="name">{{ file.name }}</span>
      <button class="icon-btn" :title="t('close')" @click.stop="close"><Icon name="x" /></button>
    </div>
  </div>
</template>
