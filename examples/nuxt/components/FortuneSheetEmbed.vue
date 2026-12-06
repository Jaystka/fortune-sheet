<script setup lang="ts">
/**
 * Komponen Vue 3 / Nuxt 3 yang dapat dipakai ulang. Membungkus @fortune-sheet/embed-sdk.
 * - SDK dibuat di onMounted (client only) dan dihancurkan di onBeforeUnmount.
 * - Token sesi TIDAK diberikan sebagai prop statis: `getSessionToken` dipanggil untuk token awal dan setiap
 *   pembaruan (token berumur pendek), dan harus memanggil BACKEND Anda (bukan FortuneSheet langsung).
 */
import { onBeforeUnmount, onMounted, ref, shallowRef, watch } from "vue";
import { FortuneSheetEmbed, type ExportPayload, type ExportSettings } from "@fortune-sheet/embed-sdk";

const props = withDefaults(
  defineProps<{
    baseUrl: string;
    documentId: string;
    getSessionToken: () => Promise<string>;
    mode?: "edit" | "view";
    theme?: "light" | "dark";
    exportSettings?: ExportSettings;
    /** Kirim data ke backend Anda. Resolve = sukses (setelah COMMIT), reject = gagal. */
    onExport?: (payload: ExportPayload) => Promise<{ message?: string; hostRef?: string } | void>;
  }>(),
  { mode: "edit", theme: "light" }
);
const emit = defineEmits<{
  (e: "ready"): void;
  (e: "saved", revision: number): void;
  (e: "error", message: string): void;
}>();

const container = ref<HTMLElement | null>(null);
const editor = shallowRef<FortuneSheetEmbed | null>(null);
const state = ref<"loading" | "ready" | "error">("loading");
const errorMessage = ref("");

onMounted(async () => {
  try {
    const ed = new FortuneSheetEmbed({
      container: container.value!,
      baseUrl: props.baseUrl,
      documentId: props.documentId,
      getSessionToken: props.getSessionToken,
      mode: props.mode,
      theme: props.theme,
      export: props.exportSettings,
    });
    editor.value = ed;
    ed.on("saved", (p) => emit("saved", p.revision));
    ed.on("error", (p) => emit("error", p.message));
    if (props.onExport) ed.on("export", (payload) => props.onExport!(payload));
    await ed.ready();
    state.value = "ready";
    emit("ready");
  } catch (e) {
    state.value = "error";
    errorMessage.value = (e as Error).message;
    emit("error", errorMessage.value);
  }
});

onBeforeUnmount(() => {
  editor.value?.destroy();
  editor.value = null;
});

watch(() => props.theme, (t) => state.value === "ready" && editor.value?.setTheme(t));
watch(() => props.mode, (m) => state.value === "ready" && editor.value?.setReadOnly(m === "view"));

defineExpose({ editor });
</script>

<template>
  <div class="fs-embed">
    <div ref="container" class="fs-embed__frame" />
    <div v-if="state === 'loading'" class="fs-embed__overlay" role="status">Memuat spreadsheet…</div>
    <div v-else-if="state === 'error'" class="fs-embed__overlay fs-embed__error" role="alert">
      Gagal memuat spreadsheet: {{ errorMessage }}
    </div>
  </div>
</template>

<style scoped>
.fs-embed { position: relative; width: 100%; height: 100%; min-height: 360px; }
.fs-embed__frame { position: absolute; inset: 0; }
.fs-embed__overlay { position: absolute; inset: 0; display: grid; place-items: center; background: rgba(255,255,255,.85); }
.fs-embed__error { color: #8a1f14; }
</style>
