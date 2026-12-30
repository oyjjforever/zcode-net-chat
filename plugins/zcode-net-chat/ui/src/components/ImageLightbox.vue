<script setup>
// An image shown large over everything: the picture, and the two things to do with it — copy
// the picture itself, or copy where it is on this machine. Closed by a click on the dark, by
// Escape, or by the button. Sits above the drawer and the "start" dialog, below the toast.
import { onMounted, onBeforeUnmount } from "vue";
import { state, copyImage } from "../lib/store.js";
import { copyText } from "../lib/clipboard.js";
import { t } from "../lib/text.js";
import Icon from "./Icon.vue";

const props = defineProps({ file: { type: Object, required: true }, dataUrl: { type: String, required: true } });

function close() { state.lightbox = null; }
function onKeydown(event) { if (event.key === "Escape") { event.preventDefault(); close(); } }
function onBackdrop(event) { if (event.target === event.currentTarget) close(); }
// Straight from the click: the copy command only works in the click's own call (see copyImage).
function copyTheImage() { copyImage(props.file, props.dataUrl); }
function copyThePath() { copyText(props.file.path ?? ""); }

onMounted(() => document.addEventListener("keydown", onKeydown));
onBeforeUnmount(() => document.removeEventListener("keydown", onKeydown));
</script>

<template>
  <div class="lightbox" role="dialog" :aria-label="file.name" @click="onBackdrop">
    <img :src="dataUrl" :alt="file.name" @click.stop>
    <div class="lightbox-bar">
      <span class="name" :title="file.path ?? file.name">{{ file.name }}</span>
      <button class="btn sm" @click.stop="copyTheImage"><Icon name="copy" />{{ t("copyImage") }}</button>
      <button v-if="file.path" class="btn sm" @click.stop="copyThePath">{{ t("copyPath") }}</button>
      <button class="icon-btn" :title="t('close')" @click.stop="close"><Icon name="x" /></button>
    </div>
  </div>
</template>
