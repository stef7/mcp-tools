/**
 * Points git at .githooks/, so the pre-commit check runs for anyone committing here, whichever
 * agent or editor they use. Run by `npm install`; does nothing outside a git checkout.
 */
import { execFileSync } from "node:child_process";

try {
  execFileSync("git", ["config", "core.hooksPath", ".githooks"], { stdio: "ignore" });
} catch {
  // Not a git checkout (a tarball, say): nothing to hook into.
}
