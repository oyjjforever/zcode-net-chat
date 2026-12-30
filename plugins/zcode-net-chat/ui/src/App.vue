<script setup>
// The panel: a top bar (the owner, the unread count, refresh) and the view under it. The view is
// the chat; the task drawer and the "start" dialog overlay it, and settings is a sheet over all.
import { computed, onMounted, onBeforeUnmount } from "vue";
import { state, fatal, refresh, boot, openSettings } from "./lib/store.js";
import { t } from "./lib/text.js";
import { feishuLink } from "./lib/feishu-link.js";
import Icon from "./components/Icon.vue";
import ChatView from "./components/ChatView.vue";
import SettingsSheet from "./components/SettingsSheet.vue";
import ImageLightbox from "./components/ImageLightbox.vue";

// ---- the "more" menu of a conversation closes when something outside it is clicked or Escape
// is pressed. One pair of listeners on the app, as before.
function onAppClick(event) {
  if (state.menuOpen && !event.target.closest?.(".conv-menu-wrap")) {
    state.menuOpen = null;
    state.forgetConfirm = null;
  }
  if (state.messageMenu && !event.target.closest?.(".msg-menu-wrap")) state.messageMenu = null;
}
function onAppKeydown(event) {
  if (event.key !== "Escape") return;
  if (state.menuOpen) {
    state.menuOpen = null;
    state.forgetConfirm = null;
  }
  if (state.messageMenu) state.messageMenu = null;
}
onMounted(() => {
  document.getElementById("app").addEventListener("click", onAppClick);
  document.getElementById("app").addEventListener("keydown", onAppKeydown);
});
onBeforeUnmount(() => {
  document.getElementById("app")?.removeEventListener("click", onAppClick);
  document.getElementById("app")?.removeEventListener("keydown", onAppKeydown);
});

// The owner's own line in the bar: online dot, name and role, and the Feishu link.
const me = computed(() => state.status?.identity ?? {});
const attention = computed(() => Math.max(0, Number(state.status?.attention) || 0));
const link = computed(() => feishuLink(state.status?.feishu));

/** The page in place of the panel when the service could not be reached goes away; boot again. */
function retry() {
  fatal.value = null;
  void boot();
}
</script>

<template>
  <header class="bar">
    <div class="brand"><Icon name="zap" />{{ t("appName") }}<span class="sub">{{ t("tagline") }}</span></div>
    <div class="spacer" />
    <button class="me" id="me" :title="t('settings')" @click="openSettings()">
      <span :class="['dot', { on: state.status?.online }]" />
      <span>{{ me.name ?? "" }}{{ me.role ? ` · ${me.role}` : "" }}</span>
      <template v-if="link">
        <span :class="['feishu-link', link.tone]" :title="link.title">
          <span :class="['dot', link.tone]" />{{ link.text }}
        </span>
      </template>
    </button>
    <!-- With a single view there is no tab to carry the unread count; it sits in the top bar.
         It is the same number as the sidebar badge: unread tasks plus questions waiting on a choice. -->
    <span v-if="attention" class="pill hot unread-badge" :title="t('unreadTitle')">{{ attention }}</span>
    <button class="icon-btn" :class="{ spin: state.busy }" id="refresh" :title="t('refresh')" @click="refresh()"><Icon name="refresh" /></button>
  </header>
  <div id="view" class="view view-chat">
    <div v-if="fatal" class="center">
      <Icon name="alert" />
      <h3>{{ fatal.title }}</h3>
      <p>{{ fatal.message }}</p>
      <button class="btn primary" @click="retry()">{{ t("retry") }}</button>
    </div>
    <div v-else-if="!state.booted" class="center">{{ t("booting") }}</div>
    <ChatView v-else />
  </div>
  <SettingsSheet v-if="state.settingsOpen" />
  <ImageLightbox v-if="state.lightbox" :file="state.lightbox.file" :data-url="state.lightbox.dataUrl" />
</template>
