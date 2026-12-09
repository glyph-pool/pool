import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts", "test/**/*.test.ts"],
    passWithNoTests: true,
    restoreMocks: true,
    unstubGlobals: true,
    fileParallelism: false,
    env: {
      ADMIN_USERNAMES: "t_bootstrap_admin,t_reconcile_admin",
    },
  },
});
