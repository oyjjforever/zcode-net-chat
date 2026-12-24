// A day marker before the first item of each day, so a long list stays readable.
//
// Returns one row per item, `{ key, item, day, label }`: `day` is set on the row where a new
// day starts, with the label to show; items keep their own key so a re-render does not rebuild
// the ones that did not move.
export function dayBreaks(items, tsOf, keyOf) {
  const rows = [];
  let day = "";
  const dayOf = (iso) => {
    const date = new Date(iso);
    return Number.isNaN(date.getTime()) ? "" : date.toDateString();
  };
  for (const item of items) {
    const ts = tsOf(item) ?? "";
    const key = dayOf(ts);
    if (key && key !== day) {
      day = key;
      rows.push({ key: `day-${key}`, day: true, item: null, label: new Date(ts).toLocaleDateString(undefined, { month: "long", day: "numeric" }) });
    }
    rows.push({ key: `item-${keyOf(item)}`, day: false, item });
  }
  return rows;
}
