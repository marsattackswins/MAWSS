import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // These rules conflict with the imperative chart/DOM integrations and the
  // intentional external-store-to-draft synchronization used by MAWS.
  {
    rules: {
      "react-hooks/immutability": "off",
      "react-hooks/refs": "off",
      "react-hooks/set-state-in-effect": "off",
      "react-hooks/static-components": "off",
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    // Generated Istanbul/jest coverage report artifacts.
    "coverage/**",
    // Playwright / e2e artifacts.
    ".next-e2e/**",
    "test-results/**",
    "playwright-report/**",
    // Absorbed charting engine (LuxAlgo vela, Apache-2.0) — keeps its own
    // conventions and vitest suite; the app's lint rules don't apply.
    "lib/charting/**",
    // Trade Journal code (MIT, from LuxAlgo's upstream) keeps its own
    // conventions; the app's lint rules don't apply to it.
    "journal/**",
    // The journal's own pages; app/(journal)/admin is MAWS code and is linted.
    "app/(journal)/journal/**",
  ]),
]);

export default eslintConfig;
