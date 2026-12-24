// The one piece of feedback that belongs to no view: a line at the bottom of the panel that
// goes away by itself. Lives on its own element outside the app, so a re-render of any view
// never touches it.
let el = null;
let timer = 0;

export function toast(message, danger = false) {
  el ??= document.getElementById("toast");
  if (!el) return;
  el.textContent = message;
  el.className = `toast${danger ? " danger" : ""}`;
  el.hidden = false;
  clearTimeout(timer);
  timer = setTimeout(() => (el.hidden = true), danger ? 7000 : 3500);
}
