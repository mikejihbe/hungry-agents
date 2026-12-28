import comments from "@eslint-community/eslint-plugin-eslint-comments";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist/", "dist-test/", ".claude/"] },
  {
    files: ["**/*.{ts,mjs}"],
    plugins: { "@typescript-eslint": tseslint.plugin, comments },
    linterOptions: { reportUnusedDisableDirectives: "error" },
    rules: {
      // `const { drop, ...kept } = row` is how a key is left out.
      "@typescript-eslint/no-unused-vars": ["error", { ignoreRestSiblings: true }],
      "@typescript-eslint/no-explicit-any": "error",
      // A suppression says why: `-- reason` for ESLint, trailing text for TypeScript.
      "comments/require-description": "error",
      "@typescript-eslint/ban-ts-comment": "error",
    },
  },
  {
    files: ["**/*.ts"],
    languageOptions: { parser: tseslint.parser, parserOptions: { projectService: true } },
    rules: {
      "@typescript-eslint/no-floating-promises": [
        "error",
        // node:test collects these itself.
        { allowForKnownSafeCalls: [{ from: "package", package: "node:test", name: ["describe", "it", "test"] }] },
      ],
      "@typescript-eslint/no-misused-promises": "error",
    },
  },
  {
    // Older functions over a limit are counted in eslint-suppressions.json, which only shrinks.
    files: ["src/**/*.ts"],
    rules: {
      "max-lines": ["error", 500],
      "max-statements": ["error", 60],
      complexity: ["error", 10],
      "max-params": ["error", 5],
    },
  },
);
