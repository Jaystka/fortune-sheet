export default defineNuxtConfig({
  compatibilityDate: "2024-11-01",
  // Hanya di server (tidak pernah dikirim ke browser). Isi lewat NUXT_FORTUNESHEET_INTEGRATION_KEY, dst.
  runtimeConfig: {
    fortunesheetIntegrationKey: "",
    fortunesheetUrl: "http://localhost:3000",
    appOrigin: "http://localhost:5175",
    public: {
      fortunesheetUrl: "http://localhost:3000", // boleh publik: dipakai SDK sebagai baseUrl
    },
  },
});
