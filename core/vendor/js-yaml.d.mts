/**
 * js-yaml 4.1.0 (nodeca/js-yaml, MIT), vendored unmodified from the npm package's dist/js-yaml.mjs
 * so that mcp-openapi can read YAML specs without an npm dependency. Only what it uses is typed.
 */
export function load(text: string, options?: { json?: boolean; filename?: string }): unknown;
