<script setup lang="ts">
import type { ExportPayload } from "@fortune-sheet/embed-sdk";

const config = useRuntimeConfig();
const route = useRoute();
const documentId = computed(() => String(route.query.doc || ""));
const lastResult = ref("");
const sheet = ref<{ editor: any } | null>(null);
const { data: products, refresh } = await useFetch<unknown[]>("/api/products");

async function getSessionToken() {
  const r = await $fetch<{ token: string }>("/api/sheet/session", { method: "POST", body: { documentId: documentId.value, permission: "edit" } });
  return r.token;
}

async function onExport(payload: ExportPayload) {
  try {
    const r = await $fetch<{ status: string; inserted: number; updated: number; hostRef: string }>("/api/sheet/import", { method: "POST", body: payload });
    lastResult.value = `Berhasil: ${r.inserted} baru, ${r.updated} diperbarui${r.status === "duplicate" ? " (duplikat diabaikan)" : ""}`;
    await refresh();
    return { message: lastResult.value, hostRef: r.hostRef };
  } catch (e: any) {
    const issue = e?.data?.data?.issues?.[0];
    lastResult.value = `Ditolak: ${e?.statusMessage || e.message}`;
    throw new Error(issue ? `${e.statusMessage} (baris ${issue.index + 2}: ${issue.message})` : e?.statusMessage || "Gagal menyimpan ke database aplikasi.");
  }
}

async function importFromDatabase() {
  await sheet.value!.editor.setData({ sheetName: "Inventory", columns: ["code", "product", "quantity", "price"], records: products.value });
}
</script>

<template>
  <main style="display:grid;grid-template-columns:1fr 320px;height:100vh;font-family:system-ui">
    <p v-if="!documentId" style="padding:16px">Tambahkan <code>?doc=ID_DOKUMEN</code> pada URL.</p>
    <!-- iframe hanya boleh dibuat di browser -->
    <ClientOnly v-else>
      <FortuneSheetEmbed
        ref="sheet"
        :base-url="config.public.fortunesheetUrl"
        :document-id="documentId"
        :get-session-token="getSessionToken"
        :export-settings="{ sheetName: 'Inventory', headerRow: 1, columns: [
          { column: 'A', field: 'code', type: 'string', required: true },
          { column: 'B', field: 'product', type: 'string', required: true },
          { column: 'C', field: 'quantity', type: 'integer', required: true },
          { column: 'D', field: 'price', type: 'number', required: true } ] }"
        :on-export="onExport"
      />
    </ClientOnly>
    <aside style="padding:12px;overflow:auto;border-left:1px solid #ddd">
      <h3>Database aplikasi</h3>
      <button @click="importFromDatabase">Muat dari database → sheet</button>
      <p v-if="lastResult" role="status">{{ lastResult }}</p>
      <pre>{{ JSON.stringify(products, null, 2) }}</pre>
    </aside>
  </main>
</template>
