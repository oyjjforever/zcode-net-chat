<script setup>
// The settings sheet, over everything. Drawn from `state.form`, a copy of the profile as it was
// when the sheet opened, so that what is typed is kept while the panel goes on refreshing under
// it; the Feishu section reads the live status, since it is the service's state and not a form.
import { computed, ref, watch, nextTick, onMounted } from "vue";
import { state, saveSettings, closeSettings, clearTeamKey, requestGrants, feishu, feishuForm, feishuSaveCredentials, feishuReconnect, feishuUnbind, setFeishuNotify, feishuMakeInvitation } from "../lib/store.js";
import { t, ago } from "../lib/text.js";
import { APP } from "../version.js";
import { copyText } from "../lib/clipboard.js";
import Icon from "./Icon.vue";

const f = computed(() => state.form ?? {});
const status = computed(() => state.status ?? {});
const settings = computed(() => status.value.settings ?? {});
const grants = computed(() => status.value.grants ?? {});
const projects = computed(() => state.projects ?? []);
const models = computed(() => status.value.models ?? []);
const staleModel = computed(() => Boolean(f.value.defaultModel) && !models.value.some((model) => model.id === f.value.defaultModel));

// ---- the sheet is the scroll container; where it was scrolled to survives a redraw (a setting
// changed, the Feishu state moved on), or every redraw throws it to the top.
const sheet = ref(null);
let scrollTop = 0;

// ---- it takes the focus when it opens, so Escape closes it from wherever the owner then tabs
// to. Synchronously after it is in the document (the frame runs no animation frames).
onMounted(() => {
  if (state.settingsJustOpened) {
    state.settingsJustOpened = false;
    sheet.value?.focus();
  }
  if (scrollTop) sheet.value.querySelector(".panel").scrollTop = scrollTop;
});
function onOverlay(event) { if (event.target === event.currentTarget) closeSettings(); }
function onKeydown(event) { if (event.key === "Escape") { event.preventDefault(); closeSettings(); } }

const grantState = (value) => (value === true ? "yes" : value === false ? "no" : "unknown");
const grantClass = (value) => (value === true ? "ok" : value === false ? "danger" : "");

// ---- Feishu
const stateName = computed(() => `feishuState${(feishu.value.state ?? "off").replace(/^./, (c) => c.toUpperCase())}`);
const tagClass = computed(() => (feishu.value.state === "listening" ? "tag ok" : ["connecting", "reconnecting"].includes(feishu.value.state) ? "tag warn" : "tag danger"));
const bindings = computed(() => feishu.value.bindingsList ?? []);
const invitation = computed(() => feishu.value.invitation ?? null);
// The form value, not the saved one: the owner may have switched auto-answer on in this sheet
// and not saved yet, and the two must still not be on together when they do.
const notifyBlocked = computed(() => f.value.autoAnswer === "on");
const inviteCode = ref(null);
const inviteMinutes = computed(() => String(Math.max(1, Math.round((invitation.value?.expiresInMs ?? 0) / 60_000))));

function copyInvite() {
  copyText(invitation.value.code, t("feishuInviteCopied"), () => inviteCode.value?.select());
}

function copyDiagnostics() {
  copyText(JSON.stringify({
    version: APP.version, serviceVersion: status.value.version, owner: status.value.owner, port: status.value.port,
    addresses: status.value.addresses, identity: status.value.identity, online: status.value.online, known: status.value.known,
    capabilities: status.value.capabilities, grants: status.value.grants,
  }, null, 2));
}

// The Feishu credentials' App ID is filled from the status the first time the sheet is drawn,
// and from then on is what the owner typed (see feishuForm).
watch(feishu, (value) => { if (feishuForm.appId === undefined) feishuForm.appId = value.appId ?? ""; }, { immediate: true });

void nextTick;
void t;
</script>

<template>
  <div ref="sheet" class="sheet" id="sheet" tabindex="-1" @click="onOverlay" @keydown="onKeydown">
    <div class="panel">
      <div class="toolbar">
        <h2 class="spacer">{{ t("settings") }}</h2>
        <button class="icon-btn" :title="t('cancel')" @click="closeSettings()"><Icon name="x" /></button>
      </div>

      <section>
        <div class="field"><label>{{ t("displayName") }}</label><input class="input" maxlength="60" v-model="f.name" data-focus-key="settings.name"></div>
        <div class="field"><label>{{ t("roleLabel") }}</label><input class="input" maxlength="40" :placeholder="t('rolePh')" v-model="f.role" data-focus-key="settings.role"></div>
      </section>

      <section>
        <h3>{{ t("teamKey") }}</h3>
        <input class="input mono" type="password" autocomplete="off" :placeholder="t('teamKeyPh')" v-model="f.teamKey" data-focus-key="settings.teamKey">
        <div class="small muted" style="margin-top:6px">{{ t("teamKeyHint") }}</div>
        <div v-if="settings.hasTeamKey" class="small muted" style="margin-top:6px">{{ t("teamKey") }}：{{ t("yes") }} · {{ settings.teamTag ?? "" }}</div>
      </section>

      <section>
        <h3 class="inline">{{ t("feishu") }}<span :class="tagClass">{{ t(stateName) }}</span></h3>
        <div class="small muted" style="margin-top:4px">{{ t("feishuHint") }}</div>
        <div v-if="feishu.state === 'unconfigured' || !feishu.configured" class="notice warn">{{ t("feishuConfigure") }}</div>
        <div v-else-if="feishu.lastError" class="notice warn">{{ feishu.lastError }}</div>

        <!-- The credentials: App ID always editable; the Secret is never shown back, only whether one is saved. -->
        <div style="margin-top:10px">
          <div class="field"><label>{{ t("feishuAppId") }}</label><input class="input mono" id="feishu-app-id" maxlength="32" autocomplete="off" placeholder="cli_…" v-model="feishuForm.appId"></div>
          <div class="field">
            <label class="inline">{{ t("feishuAppSecret") }}<span v-if="feishu.hasSecret" class="tag ok" style="margin-left:6px">{{ t("feishuSecretSaved") }}</span></label>
            <input class="input mono" id="feishu-app-secret" type="password" maxlength="128" autocomplete="new-password" :placeholder="feishu.hasSecret ? t('feishuSecretPh') : ''" v-model="feishuForm.secret">
          </div>
          <div class="small muted">{{ t("feishuCredentialsHint") }}</div>
          <div class="actions">
            <button class="btn sm" @click="feishuSaveCredentials()">{{ t("feishuSave") }}</button>
            <button v-if="feishu.state === 'listening'" class="btn sm" @click="feishuReconnect()">{{ t("feishuReconnect") }}</button>
          </div>
        </div>

        <!-- Binding is by invitation: the owner makes a code here and sends it to the bot from
             the Feishu account to be bound. Offered only while nobody is bound: one machine, one
             owner; to change it, unbind first. -->
        <div v-if="!bindings.length" style="margin-top:10px">
          <div class="small muted">{{ t("feishuInviteHow") }}</div>
          <div v-if="invitation" style="margin-top:6px">
            <div class="inline" style="flex-wrap:wrap;gap:8px">
              <!-- A read-only field rather than plain text: tapping it selects the whole code. -->
              <input ref="inviteCode" class="mono" readonly :value="invitation.code" data-focus-key="feishu-invite-code" style="font-size:20px;letter-spacing:0.2em;width:auto;padding:4px 10px;border:1px solid var(--border);border-radius:8px;background:var(--bg-2)" @click="$event.currentTarget.select()">
              <button class="btn sm" @click="copyInvite">{{ t("feishuInviteCopy") }}</button>
            </div>
            <div class="small muted" style="margin-top:6px">{{ t("feishuInviteWaiting", { minutes: inviteMinutes }) }}</div>
          </div>
          <div v-else class="actions" style="margin-top:6px">
            <button class="btn sm primary" @click="feishuMakeInvitation()">{{ t("feishuInviteMake") }}</button>
          </div>
        </div>
        <div class="check" style="margin-top:10px">
          <input type="checkbox" :checked="settings.feishuNotify === true" :disabled="notifyBlocked" @change="setFeishuNotify($event.target.checked)">
          <span>{{ t("feishuNotify") }}</span>
        </div>
        <div class="small muted" style="margin-left:22px">{{ notifyBlocked ? t("feishuNotifyBlocked") : t("feishuNotifyHint") }}</div>
        <div class="small muted" style="margin-top:12px;font-weight:600">{{ t("feishuBound") }}（{{ bindings.length }}）</div>
        <div class="small muted">{{ t("feishuBoundHint") }}</div>
        <template v-if="bindings.length">
          <div v-for="entry in bindings" :key="entry.openId" class="kv" style="margin:6px 0;padding:6px 8px;border:1px solid var(--border);border-radius:8px">
            <dt>{{ entry.name }}</dt>
            <dd class="inline" style="justify-content:space-between;width:100%">
              <span class="mono muted">{{ entry.maskedOpenId }}</span>
              <span class="small muted">{{ entry.lastMessageAt ? t("feishuLast", { time: ago(entry.lastMessageAt) }) : t("feishuNever") }}</span>
              <button class="btn sm danger" @click="feishuUnbind(entry.openId)">{{ t("feishuUnbind") }}</button>
            </dd>
          </div>
        </template>
        <div v-else class="small muted" style="margin:4px 0 0 0">{{ t("feishuNoBindings") }}</div>
      </section>

      <section>
        <h3>{{ t("autoExecute") }}</h3>
        <select class="select" v-model="f.autoExecute">
          <option value="off">{{ t("autoOff") }}</option>
          <option value="trusted">{{ t("autoTrusted") }}</option>
        </select>
        <div v-if="f.autoExecute === 'trusted'" class="notice warn">{{ t("autoWarn") }}</div>
        <!-- Who answers a question the other side asks about work sent from here: the agent
             picks, or the owner does (told on Feishu when that is on). One or the other. -->
        <h3 style="margin-top:14px">{{ t("autoAnswer") }}</h3>
        <select class="select" v-model="f.autoAnswer" :disabled="settings.feishuNotify === true">
          <option value="off">{{ t("autoAnswerOff") }}</option>
          <option value="on">{{ t("autoAnswerOn") }}</option>
        </select>
        <div v-if="f.autoAnswer === 'on'" class="notice warn">{{ t("autoAnswerWarn") }}</div>
        <div class="small muted">{{ settings.feishuNotify === true ? t("autoAnswerBlocked") : t("autoAnswerHint") }}</div>
        <div class="field" style="margin-top:10px">
          <label>{{ t("defaultProject") }}</label>
          <select class="select" v-model="f.defaultProject" :disabled="!projects.length">
            <option value="">{{ t("noDefault") }}</option>
            <option v-for="entry in projects" :key="entry.projectId" :value="entry.projectId">{{ entry.title }}</option>
          </select>
          <div class="small muted">{{ t("defaultProjectHint") }}</div>
        </div>
        <!-- The model a session is started with. The list is what this host offers (status.models);
             with none the choice is the host's own default and nothing else is offered. A setting
             the host no longer has stays selected and is said to be so, until the owner changes it. -->
        <div class="field" style="margin-top:10px">
          <label>{{ t("defaultModel") }}</label>
          <select class="select" v-model="f.defaultModel" :disabled="!models.length && !f.defaultModel">
            <option value="">{{ t("noDefaultModel") }}</option>
            <option v-for="model in models" :key="model.id" :value="model.id">{{ model.label }}</option>
            <option v-if="f.defaultModel && !models.some((model) => model.id === f.defaultModel)" :value="f.defaultModel">{{ f.defaultModel }}</option>
          </select>
          <div class="small muted">{{ t("defaultModelHint") }}</div>
          <div v-if="!models.length && !f.defaultModel" class="notice">{{ t("defaultModelNone") }}</div>
          <div v-else-if="staleModel" class="notice warn">{{ t("defaultModelStale", { model: f.defaultModel }) }}</div>
        </div>
        <div class="check" style="margin-top:10px">
          <input type="checkbox" v-model="f.announce">
          <span>{{ t("announce") }}</span>
        </div>
        <div class="small muted" style="margin-left:22px">{{ t("announceHint") }}</div>
      </section>

      <section>
        <h3>{{ t("permissions") }}</h3>
        <div class="inline" style="gap:14px;flex-wrap:wrap">
          <span class="inline">{{ t("permRead") }}<span :class="['tag', grantClass(grants.read)]">{{ t(grantState(grants.read)) }}</span></span>
          <span class="inline">{{ t("permWrite") }}<span :class="['tag', grantClass(grants.write)]">{{ t(grantState(grants.write)) }}</span></span>
          <span class="inline">{{ t("permNotify") }}<span :class="['tag', grantClass(grants.notifications)]">{{ t(grantState(grants.notifications)) }}</span></span>
        </div>
        <div v-if="status.capabilities?.requestGrants" class="actions"><button class="btn" @click="requestGrants()">{{ t("grant") }}</button></div>
        <div v-if="status.owner === 'mcp'" class="notice">{{ t("extensionHint") }}</div>
      </section>

      <section>
        <h3>{{ t("diagnostics") }}</h3>
        <dl class="kv">
          <dt>{{ t("service") }}</dt><dd>{{ status.owner === "extension" ? t("ownerExtension") : t("ownerMcp") }} · {{ t("port") }} {{ status.port ?? "-" }}</dd>
          <dt>{{ t("addresses") }}</dt><dd class="mono">{{ (status.addresses ?? []).join(", ") || "-" }}</dd>
          <dt>{{ t("instanceId") }}</dt><dd class="mono">{{ status.identity?.id ?? "-" }}</dd>
          <dt>{{ t("version") }}</dt><dd>{{ APP.version }} / {{ status.version ?? "-" }}</dd>
          <!-- Which panel this is: the one written in Vue replaced the one-file panel of the same look. -->
          <dt>{{ t("panel") }}</dt><dd data-panel="vue">{{ t("panelValue", { version: APP.version }) }}</dd>
        </dl>
        <div class="actions"><button class="btn sm" @click="copyDiagnostics()"><Icon name="copy" />{{ t("copy") }}</button></div>
      </section>

      <div class="actions">
        <button class="btn primary" @click="saveSettings()">{{ t("save") }}</button>
        <button v-if="settings.hasTeamKey" class="btn danger" @click="clearTeamKey()">{{ t("clearKey") }}</button>
      </div>
    </div>
  </div>
</template>
