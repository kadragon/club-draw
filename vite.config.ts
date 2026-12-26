import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vitest/config";

export default defineConfig(({ mode }) => ({
  plugins: mode === "test" ? [] : [cloudflare()],
  environments: {
    client: {
      build: {
        target: "es2022",
        rollupOptions: {
          // Participant page is its own entry so phones skip the wheel/confetti/sound bundle.
          input: { main: "index.html", pick: "pick.html" },
        },
      },
    },
  },
  test: {
    environment: "node",
    include: ["test/**/*.test.ts"],
  },
}));
