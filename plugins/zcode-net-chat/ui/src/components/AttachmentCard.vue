<script setup>
// One attachment of a thread message. A picture shows as a thumbnail that opens large
// (ImageLightbox, by the drawer's say-so); any other file shows as a card with its name and
// size — nothing more to do with it from here (the agent on this machine reads it by path).
// The bytes of a picture come back through a call (the frame cannot fetch), so it appears once
// that has answered; until then the name of the file stands in for it.
import { ref, computed, watch } from "vue";
import { attachmentDataUrl, isImageAttachment } from "../lib/store.js";
import { t } from "../lib/text.js";
import Icon from "./Icon.vue";

const props = defineProps({ file: { type: Object, required: true } });
const emit = defineEmits(["open"]);

const image = computed(() => isImageAttachment(props.file));
const dataUrl = ref(null);
const failed = ref(null);
const sizeLabel = computed(() => {
  const size = Number(props.file.size ?? 0);
  if (!size) return "";
  return size < 1024 ? `${size} B` : size < 1024 * 1024 ? `${Math.max(1, Math.round(size / 1024))} KB` : `${(size / 1024 / 1024).toFixed(1)} MB`;
});
const extension = computed(() => (String(props.file.name ?? "").split(".").at(-1) || "").toUpperCase().slice(0, 6));

async function load() {
  failed.value = null;
  dataUrl.value = null;
  if (!image.value || !props.file.fetched) return;
  try {
    dataUrl.value = await attachmentDataUrl(props.file);
  } catch (error) {
    failed.value = error?.message ?? String(error);
  }
}
watch(() => props.file.path, load, { immediate: true });

function open() {
  if (dataUrl.value) emit("open", { file: props.file, dataUrl: dataUrl.value });
}
</script>

<template>
  <template v-if="image">
    <button type="button" :class="['attach-thumb', { loading: file.fetched && !dataUrl && !failed }]" :title="file.name" :disabled="!dataUrl" @click="open">
      <img v-if="dataUrl" :src="dataUrl" :alt="file.name">
      <span v-else-if="!file.fetched && !file.error" class="attach-note">{{ t("attachFetching") }}</span>
      <span v-else class="attach-note attach-missing">{{ t("attachMissing") }} · {{ file.name }}</span>
    </button>
  </template>
  <div v-else class="attach-file" :title="file.name">
    <span class="attach-ext">{{ extension || "FILE" }}</span>
    <span class="attach-file-body">
      <span class="attach-file-name">{{ file.name }}</span>
      <span v-if="!file.fetched && !file.error" class="attach-file-meta">{{ t("attachFetching") }}</span>
      <span v-else-if="file.error" class="attach-file-meta attach-missing">{{ t("attachMissing") }}</span>
      <span v-else class="attach-file-meta">{{ sizeLabel }}</span>
    </span>
    <Icon name="file" />
  </div>
</template>
