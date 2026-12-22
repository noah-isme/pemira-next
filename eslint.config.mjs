import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // Legacy Vite SPA copied verbatim from pemira/src (plan step 5). Rules relaxed to what the original
  // pemira/eslint.config.js enforced, so the copy passes lint without logic changes. Tighten per file as
  // pages are ported to the App Router (plan phase 2).
  {
    files: [
      "src/App.tsx",
      "src/{components,config,data,hooks,views,services,state,types,utils}/**/*.{ts,tsx}",
      "src/router/{AdminProtectedRoute,ProtectedRoute,PublicOnlyRoute,routes}.{ts,tsx}",
      "src/router/__tests__/**/*.{ts,tsx}",
    ],
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      // Original config made these errors, but the copied code already violated it; warn until ported.
      "@typescript-eslint/no-unused-vars": ["warn", { varsIgnorePattern: "^[A-Z_]" }],
      "@typescript-eslint/ban-ts-comment": ["error", { "ts-nocheck": "allow-with-description" }],
      "react-hooks/set-state-in-effect": "off",
      "react-hooks/immutability": "off",
      "react-hooks/purity": "off",
      "react/no-unescaped-entities": "off",
      "@next/next/no-img-element": "off",
      "@next/next/no-html-link-for-pages": "off",
      "@next/next/no-location-assign-relative-destination": "off",
    },
  },
  // Server code stays on the server (plan step 13). Client code (everything under src/ except the server
  // modules, Route Handlers, the proxy and instrumentation) may not import src/server/** or the server env module.
  // `server-only` in each server module also fails a build that pulls one into a client bundle.
  {
    files: ["src/**/*.{ts,tsx,js,jsx,mjs}"],
    ignores: ["src/server/**", "src/app/**/route.{ts,tsx,js}", "src/proxy.ts", "src/instrumentation.ts", "src/env/server.ts", "**/*.test.{ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "^@/server(/|$)|^(\\.\\.?/)+(.*/)?server(/|$)|^@/env/server$|^(\\.\\.?/)+(.*/)?env/server$",
              message: "Client code may not import server modules (src/server/**, src/env/server). Call the API through src/utils/apiClient.ts.",
            },
          ],
        },
      ],
    },
  },
  // Data access rules (src/server/db.ts): inside withTx every statement uses the transaction's `tx`; a pool
  // query, a nested withTx or a raw pool client in the callback would run outside the transaction (and wait
  // for ever on itself with DB_POOL_MAX=1). The pool itself is used only by db.ts. db.ts also refuses these at
  // run time (PoolQueryInsideTransactionError).
  {
    files: ["src/**/*.{ts,tsx}"],
    ignores: ["src/server/db.ts", "**/*.test.{ts,tsx}", "src/server/__tests__/**"],
    rules: {
      "no-restricted-syntax": [
        "error",
        {
          selector: "CallExpression[callee.name='withTx'] CallExpression[callee.name=/^(query|withTx|acquire|getPool)$/]",
          message: "A second pool query inside withTx: use the transaction's tx.query (the callback's argument).",
        },
        {
          selector: "CallExpression[callee.name='withTx'] CallExpression[callee.property.name=/^(query|connect)$/][callee.object.name=/^(pool|db)$/]",
          message: "A pool query inside withTx: use the transaction's tx.query (the callback's argument).",
        },
        {
          selector: "CallExpression[callee.name='getPool']",
          message: "Use query() or withTx() from src/server/db.ts; the pool is used only there.",
        },
      ],
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
    "playwright-report*/**",
    "test-results*/**",
  ]),
]);

export default eslintConfig;
