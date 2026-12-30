<script setup>
// One image of a thread message, as a thumbnail. Its bytes come back through a call (the frame
// cannot fetch), so the picture appears once that has answered; until then the name of the file
// stands in for it. A click shows it large (ImageLightbox, by the drawer's say-so).
import { ref, watch } from "vue";
import { attachmentDataUrl } from "../lib/store.js";
import { t } from "../lib/text.js";

const props = defineProps({ file: { type: Object, required: true } });
const emit = defineEmits(["open"]);

const dataUrl = ref(null);
const failed = ref(null);

async function load() {
  failed.value = null;
  dataUrl.value = null;
  if (!props.file.fetched) return;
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
  <button type="button" :class="['attach-thumb', { loading: file.fetched && !dataUrl && !failed }]" :title="file.name" :disabled="!dataUrl" @click="open">
    <img v-if="dataUrl" :src="dataUrl" :alt="file.name">
    <span v-else-if="!file.fetched && !file.error" class="attach-note">{{ t("attachFetching") }}</span>
    <span v-else class="attach-note attach-missing">{{ t("attachMissing") }} · {{ file.name }}</span>
  </button>
</template>
