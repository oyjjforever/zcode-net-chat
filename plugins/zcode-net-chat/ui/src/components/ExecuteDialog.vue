<script setup>
// The "start" dialog: which local project to run the task in, what that project goes by, and
// whether in a new session or one that already exists. One dialog for both places a task is
// started from (the drawer and the bubble in the chat).
//
// The dialog's top is fixed once, when nothing in it is loading any more (see anchor below):
// a note line comes and goes while the owner types, and a box that re-centres on every change
// of its height makes every control in it drift up and down under the pointer.
import { computed, ref, watch, nextTick } from "vue";
import { state, executionOf, dialogProjects, sessionsOfProject, loadSessions, projectNameField, defaultProjectChoice, closeExecuteDialog, executeItem, MAX_SESSION_OPTIONS } from "../lib/store.js";
import { t } from "../lib/text.js";
import { projectNameOf, projectNameKey } from "../lib/conversations.js";
import Icon from "./Icon.vue";

const props = defineProps({ item: { type: Object, required: true } });

const ex = computed(() => executionOf(props.item.id));
const projects = dialogProjects;
const choice = computed(() => ex.value.projectChoice ?? "");
const loading = computed(() => Boolean(ex.value.loadingProjects));
const canListSessions = computed(() => state.status?.capabilities?.listSessions === true && state.status?.capabilities?.sendToSession === true);
// A task that names a project none of this machine's goes by opens on no project at all:
// which directory is that project is to be chosen, and nothing starts before it is.
const choosing = computed(() => !choice.value && projects.value.length > 0);
// "Not in a project" is always offered, and is the only option when none can be listed.
const noProject = computed(() => choice.value === "none" || (!choice.value && !projects.value.length));
// Whether a task can be put in an existing session: only for a real project, and only when
// the host can both list its sessions and take input for one.
const reusable = computed(() => canListSessions.value && !noProject.value && Boolean(choice.value));
const listed = computed(() => (reusable.value ? (sessionsOfProject.get(choice.value) ?? null) : null));
const sessions = computed(() => listed.value?.sessions ?? []);
const sessionChoice = computed(() => (reusable.value ? (ex.value.sessionChoice ?? "") : ""));
const sessionsLoading = computed(() => listed.value?.loading === true);

// The project's name, picked from a plain select (the names this machine's projects go by, or
// "no name", or a new one typed in a field that then appears): the browser draws a datalist's
// popup wherever it likes, which put the list off in a corner of the panel.
const shown = computed(() => projects.value.find((entry) => entry.projectId === choice.value) ?? null);
const currentName = computed(() => projectNameOf(props.item) || shown.value?.name || "");
const fieldName = computed(() => projectNameField(props.item, ex.value, projects.value));
const knownNames = computed(() => [...new Set(projects.value.map((entry) => entry.name).filter(Boolean))]);
// "" = no name, "__new" = a name typed in the field below, anything else = that name.
const pickValue = computed(() => {
  if (ex.value.projectNameEditing) return "__new";
  if (ex.value.projectNameTyped) return knownNames.value.includes(fieldName.value) ? fieldName.value : "__new";
  return currentName.value ? (knownNames.value.includes(currentName.value) ? currentName.value : "__new") : "";
});
const newName = computed(() => pickValue.value === "__new");
const typed = computed(() => fieldName.value.trim());
const renameNote = computed(() => !noProject.value && shown.value?.name && typed.value && projectNameKey(typed.value) !== projectNameKey(shown.value.name)
  ? t("projectNameChanges", { project: shown.value.title, old: shown.value.name, new: typed.value })
  : null);

function onProject(event) {
  ex.value.projectChoice = event.target.value;
  // Another project means other sessions: the one chosen no longer applies. The name being
  // typed stays: one name for several directories is the point of the field.
  ex.value.sessionChoice = "";
  if (state.status?.capabilities?.listSessions) void loadSessions(ex.value.projectChoice);
}
function onNamePick(event) {
  const value = event.target.value;
  ex.value.projectNameEditing = value === "__new";
  // A new name starts from the one shown, so retyping it is a small edit.
  ex.value.projectName = value === "__new" ? currentName.value : value;
  ex.value.projectNameTyped = true;
}
function onNameInput(event) {
  ex.value.projectName = event.target.value;
  ex.value.projectNameTyped = true;
}
function start() {
  const selected = ex.value.projectChoice ?? "";
  const session = reusable.value ? (ex.value.sessionChoice ?? "") : "";
  // The name as the field holds it is confirmed with the start, for a real project only.
  const projectName = selected !== "none" ? projectNameField(props.item, ex.value, projects.value) : undefined;
  closeExecuteDialog();
  void executeItem(props.item, selected, session, projectName);
}
function onOverlay(event) { if (event.target === event.currentTarget) closeExecuteDialog(); }
function onKeydown(event) { if (event.key === "Escape") { event.preventDefault(); closeExecuteDialog(); } }

// ---- the focus goes to the project pick once, on the render that shows the dialog. Only until
// it has it: checked on every render instead, it took the focus off the name field each time a
// letter was typed there. The pick is not there on the first render (the project list is still
// loading), so the flag stays until the focus was actually placed.
const projectPick = ref(null);
const box = ref(null);
// The top is kept in a style variable on the box, in the description so that a re-render keeps it.
const dialogTop = ref(null);
let anchored = false;

/** Whether the dialog is still waiting for the project or session list. */
const loadingLists = computed(() => {
  if (!ex.value || ex.value.loadingProjects) return true;
  if (state.status?.capabilities?.listSessions && choice.value && choice.value !== "none") return sessionsOfProject.get(choice.value)?.loading === true;
  return false;
});

/**
 * Puts the dialog where its height at opening centres it, once, and leaves the top there. The
 * box is absolutely positioned, so a note line appearing under the name field grows it downward
 * instead of moving the controls already on screen. The dialog's height keeps growing while it
 * opens (the project list, then the sessions of the project shown arrive in turn), so it is
 * measured only once nothing is loading.
 */
function anchor() {
  if (!box.value) return;
  if (anchored || loadingLists.value) return;
  anchored = true;
  const view = box.value.ownerDocument.defaultView;
  const room = view.innerHeight - 32;
  dialogTop.value = Math.max(16, Math.round((room - box.value.offsetHeight) / 2) + 16);
}
watch(loadingLists, async (value) => {
  if (value) return;
  // The dialog takes the focus when it appears, so the project can be picked at once.
  if (state.executeDialogJustOpened && projectPick.value) {
    state.executeDialogJustOpened = false;
    projectPick.value.focus();
  }
  await nextTick();
  anchor();
}, { immediate: true, flush: "post" });

const boxStyle = computed(() => (dialogTop.value == null ? "" : `--dialog-top:${dialogTop.value}px;--dialog-lift:0px`));
const nameInput = ref(null);
</script>

<template>
  <div class="dialog" @click="onOverlay" @keydown="onKeydown">
    <div ref="box" class="dialog-box" role="dialog" :aria-label="t('executeTitle')" :style="boxStyle">
      <h2>{{ t("executeTitle") }}</h2>
      <div class="task-name">{{ item.payload.title ?? "" }}</div>
      <div class="field">
        <label>{{ t("executeWhichProject") }}</label>
        <div v-if="loading" class="small muted">{{ t("loading") }}</div>
        <select v-else ref="projectPick" class="select" data-focus-key="execute.project" :disabled="loading || Boolean(sessionChoice)" @change="onProject">
          <option v-if="projects.length" value="" disabled :selected="choosing">{{ t("chooseProject") }}</option>
          <option v-for="entry in projects" :key="entry.projectId" :value="entry.projectId" :selected="entry.projectId === choice">{{ entry.name ? `${entry.title} · ${entry.name}` : entry.title }}</option>
          <option value="none" :selected="noProject">{{ t("runNoProject") }}</option>
        </select>
        <div v-if="noProject && !loading" class="small muted" style="margin-top:6px">{{ t("runNoProjectHint") }}</div>
      </div>

      <!-- The name the project goes by from now on: what the task came with, else what this
           project already goes by, else whatever the owner types. -->
      <div class="field">
        <label for="execute-project-name">{{ t("projectName") }}</label>
        <select class="select" id="execute-project-name" data-focus-key="execute.projectName" :disabled="loading || noProject" @change="onNamePick">
          <option value="" :selected="pickValue === ''">{{ t("projectNameNone") }}</option>
          <option v-for="name in knownNames" :key="name" :value="name" :selected="pickValue === name">{{ name }}</option>
          <option value="__new" :selected="newName">{{ t("projectNameNew") }}</option>
        </select>
        <input
          v-if="newName" ref="nameInput" class="input" id="execute-project-name-input" maxlength="60" autocomplete="off"
          :placeholder="t('projectNameNewPh')" :value="fieldName" :disabled="loading" data-focus-key="execute.projectNameInput" @input="onNameInput"
        >
        <div class="small muted" style="margin-top:6px">{{ t("projectNameHint") }}</div>
        <div v-if="renameNote" class="small muted" style="margin-top:6px">{{ renameNote }}</div>
      </div>

      <!-- The session choice is shown only where it can be made; elsewhere a new session is
           what happens, and the project line above already says everything. -->
      <div v-if="canListSessions" class="field">
        <label>{{ t("executeWhichSession") }}</label>
        <select class="select" data-focus-key="execute.session" :disabled="loading || !reusable || sessionsLoading" @change="ex.sessionChoice = $event.target.value">
          <option value="" :selected="sessionChoice === ''">{{ t("newSession") }}</option>
          <option v-for="session in sessions.slice(0, MAX_SESSION_OPTIONS)" :key="session.sessionId" :value="session.sessionId" :selected="session.sessionId === sessionChoice">
            {{ session.title || session.sessionId }}（{{ session.running ? t("sessionRunning") : t("sessionIdle") }}）
          </option>
        </select>
        <div v-if="!reusable" />
        <div v-else-if="listed?.failed" class="small muted" style="margin-top:6px">{{ t("sessionListFailed") }}</div>
        <div v-else-if="listed?.loading" class="small muted" style="margin-top:6px">{{ t("loading") }}</div>
        <div v-else class="small muted" style="margin-top:6px">{{ sessionChoice ? t("reuseSessionHint") : t("newSessionHint") }}</div>
      </div>

      <div class="actions">
        <button class="btn" @click="closeExecuteDialog()">{{ t("cancel") }}</button>
        <button class="btn primary" :disabled="loading || sessionsLoading || choosing" @click="start"><Icon name="play" />{{ t("execute") }}</button>
      </div>
    </div>
  </div>
</template>
