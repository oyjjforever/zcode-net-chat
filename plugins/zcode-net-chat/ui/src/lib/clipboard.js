// Copies text to the clipboard. The panel runs in an iframe sandboxed with `allow-scripts`
// only: there `navigator.clipboard.writeText` is refused outright, and
// `document.execCommand("copy")` works only inside the click's own call — so that one is
// tried first, synchronously, before anything is awaited. Where neither is allowed the text is
// shown so it can be copied by hand, and `onFail` is called for the caller to do what it can
// (select the text in place, say).
import { t } from "./text.js";
import { toast } from "./toast.js";

export function copyText(text, okText = t("copied"), onFail = null) {
  const failed = () => {
    toast(t("copyByHand", { text }), false);
    onFail?.();
  };
  // A hidden textarea holding the text, selected and copied through the old command.
  let field = null;
  try {
    field = document.createElement("textarea");
    field.value = text;
    field.setAttribute("readonly", "");
    field.style.cssText = "position:fixed;top:0;left:0;opacity:0;pointer-events:none";
    document.body.append(field);
    field.select();
    field.setSelectionRange(0, text.length);
    if (document.execCommand("copy")) {
      toast(okText);
      return;
    }
  } catch {
    // Fall through to the asynchronous API.
  } finally {
    field?.remove();
  }
  // Not in the click's call any more, so this is the only way left; it is refused in most sandboxes.
  try {
    const request = navigator.clipboard?.writeText?.(text);
    if (request && typeof request.then === "function") {
      request.then(() => toast(okText), failed);
      return;
    }
  } catch {
    // Neither way works here.
  }
  failed();
}
