import { bindings, defineConfig } from "cf/config";

export default defineConfig({
  accountId: "6ed03d41ee9287a3e0e5bde9a6772812",
  worker: {
    name: "club-draw",
    compatibilityDate: "2026-01-01",
    entrypoint: "worker/index.ts",
    assets: {
      notFoundHandling: "single-page-application",
      runWorkerFirst: ["/api/*"],
    },
    env: {
      DB: bindings.d1({
        name: "club-draw-db",
        id: "6df08702-1d10-4848-9de3-a5b85942afd9",
      }),
      ASSETS: bindings.assets(),
    },
  },
});
