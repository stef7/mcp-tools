/**
 * The vendored OpenAPI document (spec.json, built by scripts/vendor-printify-spec.mjs), read once
 * into an index the tools can search, resolve a call against, and validate with. The reading,
 * searching and checking live in core/openapi.ts, which mcp-openapi shares; what is Printify's
 * own here is where the document comes from and what a failed lookup suggests next.
 */
import vendored from "./spec.json";
import {
  buildIndex as build,
  resolve as resolveIn,
  type Index,
  type Loaded,
  type Resolved,
} from "../../../core/openapi";

export {
  check,
  checkCall,
  inline,
  search,
  type Checked,
  type Findings,
  type Index,
  type Loaded,
  type Operation,
  type Param,
  type Resolved,
  type Schema,
} from "../../../core/openapi";

/** Turns an OpenAPI document into an index, or says what is wrong with it. */
export const buildIndex = (doc: unknown): Loaded => build(doc, { label: "The vendored spec" });

let cached: Loaded | undefined;
/** The vendored spec, indexed once per isolate. */
export const loadSpec = (): Loaded => (cached ??= buildIndex(vendored));

/** The operation a method and path name; see core/openapi.ts. */
export const resolve = (ix: Index, method: string, path: string): Resolved | { problem: string } =>
  resolveIn(
    ix,
    method,
    path,
    "Find one with printify_search; paths look like /v1/shops/{shop_id}/products.json.",
  );
