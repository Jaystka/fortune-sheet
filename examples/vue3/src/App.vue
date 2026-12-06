<script setup lang="ts">
import { onMounted, ref } from "vue";
import type { ExportPayload } from "@fortune-sheet/embed-sdk";
import FortuneSheetEmbed from "./FortuneSheetEmbed.vue";

const baseUrl = import.meta.env.VITE_FORTUNESHEET_URL || "http://localhost:3000";
const documentId = import.meta.env.VITE_FORTUNESHEET_DOCUMENT_ID || "";
const products = ref<unknown[]>([]);
const lastResult = ref("");
const sheet = ref<InstanceType<typeof FortuneSheetEmbed> | null>(null);

// Token berumur pendek dari BACKEND Anda (bukan dari FortuneSheet langsung).
async function getSessionToken() {
  const r = await fetch("/api/sheet/session", { method: "POST" });
  if (!r.ok) throw new Error((await r.json()).error || "Gagal mengambil token sesi.");
  return (await r.json()).token as string;
}

// Dipanggil saat pengguna menekan "Kirim" di dialog ekspor. Reject => FortuneSheet menampilkan GAGAL.
async function onExport(payload: ExportPayload) {
  const r = await fetch("/api/sheet/import", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  const j = await r.json();
  if (!r.ok) {
    lastResult.value = `Ditolak: ${j.error}`;
    throw new Error(j.issues?.[0] ? `${j.error} (baris ${j.issues[0].index + 2}: ${j.issues[0].message})` : j.error);
  }
  lastResult.value = `Berhasil: ${j.inserted} baru, ${j.updated} diperbarui${j.status === "duplicate" ? " (duplikat diabaikan)" : ""}`;
  await loadProducts();
  return { message: lastResult.value, hostRef: j.hostRef };
}

async function loadProducts() {
  products.value = await (await fetch("/api/products")).json();
}

// Muat data yang sudah ada di database aplikasi ke spreadsheet.
async function importFromDatabase() {
  const rows = await (await fetch("/api/products")).json();
  await sheet.value!.editor!.setData({ sheetName: "Inventory", columns: ["code", "product", "quantity", "price"], records: rows });
}

onMounted(loadProducts);
</script>

<template>
  <main style="display:grid;grid-template-columns:1fr 320px;height:100vh;font-family:system-ui">
    <FortuneSheetEmbed
      ref="sheet"
      :base-url="baseUrl"
      :document-id="documentId"
      :get-session-token="getSessionToken"
      :export-settings="{
        sheetName: 'Inventory', headerRow: 1,
        columns: [
          { column: 'A', field: 'code', type: 'string', required: true },
          { column: 'B', field: 'product', type: 'string', required: true },
          { column: 'C', field: 'quantity', type: 'integer', required: true },
          { column: 'D', field: 'price', type: 'number', required: true },
        ],
      }"
      :on-export="onExport"
    />
    <aside style="padding:12px;overflow:auto;border-left:1px solid #ddd">
      <h3>Database aplikasi</h3>
      <button @click="importFromDatabase">Muat dari database → sheet</button>
      <p v-if="lastResult" role="status">{{ lastResult }}</p>
      <pre>{{ JSON.stringify(products, null, 2) }}</pre>
    </aside>
  </main>
</template>
