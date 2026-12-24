<script setup>
// A round disc with the first character of a name, on a colour made from the name, so the same
// person is always the same colour. Small on the line above a message, regular in a list row.
const props = defineProps({ name: { type: String, default: "" }, small: { type: Boolean, default: false } });

function hashOf(name) {
  let hash = 0;
  for (const char of String(name)) hash = (hash * 31 + char.codePointAt(0)) >>> 0;
  return hash;
}
const colour = (name) => `background:hsl(${hashOf(name) % 360} 58% 44%)`;
const initial = (name) => Array.from(String(name || "?"))[0]?.toUpperCase() ?? "?";
</script>

<template>
  <span :class="['avatar', { sm: small }]" :style="colour(props.name)" aria-hidden="true">{{ initial(props.name) }}</span>
</template>
