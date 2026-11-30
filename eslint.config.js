// SPDX-License-Identifier: Apache-2.0
import js from "@eslint/js";
import tsParser from "@typescript-eslint/parser";
import tsPlugin from "@typescript-eslint/eslint-plugin";
import globals from "globals";

export default [
  {
    ignores: [
      ".svelte-kit/**",
      "**/.output/**",
      "**/.wxt/**",
      "**/.flatpak-builder/**",
      "**/dist/**",
      "node_modules/**",
      "fuzz/target/**",
      "fuzz/artifacts/**",
      "target/**",
      "apps/gpui/target/**",
      "tmp/**",
      "docs-site/**",
      "website/**",
      "patches/**",
      "THIRD_PARTY_LICENSES.md",
    ],
  },
  js.configs.recommended,
  ...tsPlugin.configs["flat/recommended"],
  {
    files: ["**/*.{js,mjs,ts}"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "module",
      globals: {
        ...globals.node,
        ...globals.es2024,
      },
    },
    rules: {
      "@typescript-eslint/no-explicit-any": "warn",
      "@typescript-eslint/no-unused-vars": [
        "warn",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
        },
      ],
      "no-console": "off",
    },
  },
  {
    files: [
      "packages/**/*.{js,ts}",
      "web-app/**/*.{js,ts}",
      "browser-extension/entrypoints/**/*.ts",
      "browser-extension/src/**/*.ts",
    ],
    languageOptions: {
      globals: {
        ...globals.browser,
        ...globals.worker,
        ...globals.es2024,
        ...globals.node,
      },
    },
  },
  {
    files: ["browser-extension/scripts/**/*.mjs"],
    languageOptions: {
      globals: {
        ...globals.node,
        ...globals.es2024,
        chrome: "readonly",
      },
    },
  },
  {
    files: ["**/*.cjs"],
    languageOptions: {
      ecmaVersion: "latest",
      sourceType: "commonjs",
      globals: {
        ...globals.node,
      },
    },
  },
  {
    files: ["**/*.ts"],
    languageOptions: {
      parser: tsParser,
    },
  },
];
