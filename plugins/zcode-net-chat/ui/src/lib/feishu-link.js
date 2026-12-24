// Whether the Feishu long connection is up, for the top bar next to the owner's own name.
// Only while "notify on Feishu" is on: with it off the connection carries nothing anyone is
// waiting for, and the owner asked not to see it then. The words are the ones the settings
// page uses for the same states, shortened to fit; the state's colour is the same too.
import { t } from "./text.js";

/**
 * @returns {{ tone: "ok" | "warn" | "danger", text: string, title: string } | null} null when
 *   nothing is to be shown.
 */
export function feishuLink(feishu) {
  if (!feishu || feishu.feishuNotify !== true) return null;
  const state = String(feishu.state ?? "off");
  const [tone, text] =
    state === "listening" ? ["ok", t("feishuLinkUp")]
    : state === "connecting" || state === "reconnecting" ? ["warn", t("feishuLinkConnecting")]
    : ["danger", t("feishuLinkDown")];
  return { tone, text, title: t(`feishuState${state.replace(/^./, (c) => c.toUpperCase())}`) ?? "" };
}
