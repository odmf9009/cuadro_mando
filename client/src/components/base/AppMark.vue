<template>
  <span class="app-mark" :class="{ 'has-img': showImg }" :style="{ '--c': color, '--s': size + 'px' }" aria-hidden="true">
    <img v-if="showImg" :src="src" alt="" decoding="async" @error="failed = true" />
    <template v-else>{{ initial }}</template>
  </span>
</template>

<script setup>
import { computed, ref, watch } from 'vue'

// Identidad de una app: inicial sobre un tinte pálido de SU color (el del registro).
// Es identidad, no dato: nunca se usa en leyendas de gráficos ni como señal de estado.
const props = defineProps({
  name: { type: String, default: '' },
  color: { type: String, default: '#8a8f99' },
  size: { type: Number, default: 28 },
  src: { type: String, default: null },
})
const initial = computed(() => (props.name || '?').trim().charAt(0).toUpperCase())
const failed = ref(false)
watch(() => props.src, () => { failed.value = false })
const showImg = computed(() => !!props.src && !failed.value)
</script>

<style scoped>
.app-mark {
  display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0;
  width: var(--s); height: var(--s); border-radius: calc(var(--s) * 0.28);
  background: color-mix(in srgb, var(--c) 16%, var(--surface));
  color: color-mix(in srgb, var(--c) 70%, var(--text));
  font-size: calc(var(--s) * 0.46); font-weight: 600; line-height: 1;
}
.app-mark.has-img { position: relative; overflow: hidden; }
.app-mark.has-img::after { content: ''; position: absolute; inset: 0; border-radius: inherit; box-shadow: inset 0 0 0 1px rgba(128, 128, 128, 0.25); }
.app-mark img { width: 100%; height: 100%; object-fit: cover; display: block; }
</style>
