/**
 * scripts/identity.mjs: the rules that keep the owner's details out of what workers send and out
 * of this public repository. Owners and private values here are made up.
 */
import { describe, expect, it } from "vitest";
// @ts-expect-error plain ESM with no types
import { addedLines, check, ownerOf } from "../scripts/identity.mjs";

type Finding = { path: string; line: number; rule: string; message: string };
/** Built at run time, so the checker reading this file does not take it for a real address. */
const REAL = ["jane", "realmail.net"].join("@");
const lines = (text: string) => text.split("\n").map((t, i) => ({ n: i + 1, text: t }));
const rules = (path: string, text: string, opts: object = {}) =>
  (check({ path, lines: lines(text), owner: "someowner", ...opts }) as Finding[]).map(
    (f) => `${f.line}:${f.rule}`,
  );

describe("user agents", () => {
  it("refuse any of the code's own, even a bare name and version", () => {
    expect(rules("core/x.ts", 'export const UA = "tool (+https://github.com/a/b)";')).toEqual([
      "1:user-agent",
    ]);
    expect(
      rules("workers/w/src/a.ts", `headers: { "User-Agent": "tool/1.0 (${REAL})" }`),
    ).toContain("1:user-agent");
    expect(rules("core/x.ts", 'const UA = "datagov/1.0";')).toEqual(["1:user-agent"]);
    expect(rules("core/x.ts", "const UA = `tool/${version} (on Cloudflare Workers)`;")).toEqual([
      "1:user-agent",
    ]);
    expect(rules("scripts/x.mjs", 'headers.set("user-agent", "tool")')).toEqual(["1:user-agent"]);
  });

  it("read a User-Agent written over two lines", () => {
    expect(rules("core/x.ts", 'export const BOT_UA =\n  "tool/1.0";')).toEqual(["1:user-agent"]);
  });

  it("let BROWSER_UA through, where it is written and where it is sent", () => {
    expect(
      rules(
        "core/web.ts",
        'export const BROWSER_UA =\n  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +\n  "Chrome/159.0.0.0 Safari/537.36";',
      ),
    ).toEqual([]);
    expect(rules("core/x.ts", 'headers: { "User-Agent": BROWSER_UA, Accept: "a/b" }')).toEqual([]);
    expect(rules("core/x.ts", "export const UA = BROWSER_UA;")).toEqual([]);
    expect(rules("core/x.ts", 'const FORWARD = ["user-agent", "accept"];')).toEqual([]);
  });

  it("let one the owner kept through, marked on the line before", () => {
    expect(
      rules("workers/w/src/a.ts", '// identity: own UA — their own server\nconst UA = "tool/1.0";'),
    ).toEqual([]);
    expect(rules("workers/w/src/a.ts", '// some other note\nconst UA = "tool/1.0";')).toEqual([
      "2:user-agent",
    ]);
  });

  it("let one the owner kept link to its own code, but nowhere else", () => {
    const link = "const UA = `tool/1.0 (+https://github.com/someowner/repo)`;";
    expect(rules("workers/w/src/a.ts", `// identity: own UA — open\n${link}`)).toEqual([]);
    expect(rules("workers/w/src/a.ts", `// some other note\n${link}`)).toEqual([
      "2:owner-login",
      "2:user-agent",
    ]);
    expect(rules("workers/w/src/a.ts", "// identity: own UA\n// by someowner")).toEqual([
      "2:owner-login",
    ]);
  });

  it("are only checked in code that runs", () => {
    expect(rules("test/x.test.ts", 'const UA = "x (+https://example.org)";')).toEqual([]);
  });
});

describe("the owner's account", () => {
  it("is caught as a word or in a link, in any file", () => {
    expect(rules("README.md", "See https://github.com/SomeOwner/repo")).toEqual(["1:owner-login"]);
    expect(rules("core/x.ts", "// by someowner")).toEqual(["1:owner-login"]);
  });

  it("is not caught inside another word", () => {
    expect(rules("core/x.ts", "const notsomeowner2 = someowner_x;")).toEqual([]);
  });
});

describe("the owner's login in prose", () => {
  it("is allowed in commit messages and pull request text, where it is already shown", () => {
    expect(rules("commit message", "Fix for someowner", { prose: true })).toEqual([]);
  });

  it("folds a deny-list entry equal to the login into the login rule", () => {
    expect(rules("description", "by SomeOwner", { prose: true, denylist: ["someowner"] })).toEqual(
      [],
    );
    expect(rules("core/x.ts", "// SomeOwner", { denylist: ["someowner"] })).toEqual([
      "1:owner-login",
    ]);
  });
});

describe("email addresses", () => {
  it("pass only on placeholder domains and versions", () => {
    expect(rules("core/x.ts", "you@example.com a@b.example x@mail.test wrangler@4.1.0")).toEqual(
      [],
    );
    expect(rules("core/x.ts", `write to ${REAL}`)).toEqual(["1:email"]);
  });

  it("pass GitHub's own shared addresses, such as Dependabot's sign-off", () => {
    expect(
      rules("COMMIT_EDITMSG", "Signed-off-by: dependabot[bot] <support@github.com>", {
        prose: true,
      }),
    ).toEqual([]);
    expect(rules("core/x.ts", "Committer: GitHub <noreply@github.com>")).toEqual([]);
    expect(rules("core/x.ts", ["someone", "github.com"].join("@"))).toEqual(["1:email"]);
  });

  it("are let through in existing test fixtures, but not in lines a change adds", () => {
    expect(rules("test/a.test.ts", REAL, { whole: true })).toEqual([]);
    expect(rules("test/a.test.ts", REAL)).toEqual(["1:email"]);
  });

  it("always catch the committer's own address, even in a fixture", () => {
    expect(rules("test/a.test.ts", REAL.toUpperCase(), { whole: true, email: REAL })).toEqual([
      "1:email",
    ]);
  });
});

describe("private values", () => {
  it("are found in any case, and reported by number, never by value", () => {
    const found = check({
      path: "workers/w/src/a.ts",
      lines: lines("const site = 'https://My-Real-Site.example.net/';"),
      denylist: ["first value", " my-real-site.example.net "],
    }) as Finding[];
    expect(found.map((f) => f.rule)).toEqual(["private-detail"]);
    expect(found[0]!.message).toContain("#2");
    expect(JSON.stringify(found)).not.toContain("my-real-site");
  });

  it("match whole values only, so initials or a short name are not found inside other words", () => {
    const hit = (text: string) =>
      (check({ path: "core/x.ts", lines: lines(text), denylist: ["a b"] }) as Finding[]).length;
    expect(hit("this is a big public repository")).toBe(0);
    expect(hit("signed: A B, 14 Dec")).toBe(1);
    const site = (text: string) =>
      (
        check({
          path: "core/x.ts",
          lines: lines(text),
          denylist: ["real.example.net"],
        }) as Finding[]
      ).length;
    expect(site("https://www.real.example.net/path")).toBe(1);
    expect(site("unreal.example.net")).toBe(0);
  });

  it("skip generated and vendored files", () => {
    expect(rules("package-lock.json", "someowner")).toEqual([]);
    expect(rules("workers/w/worker-configuration.d.ts", "someowner")).toEqual([]);
  });
});

describe("diffs", () => {
  it("give the added lines of each file with their line numbers", () => {
    const diff = [
      "diff --git a/core/x.ts b/core/x.ts",
      "--- a/core/x.ts",
      "+++ b/core/x.ts",
      "@@ -3,0 +4,2 @@",
      "+one",
      "+two",
      "--- a/gone.ts",
      "+++ /dev/null",
      "@@ -1 +0,0 @@",
      "-bye",
    ].join("\n");
    expect(addedLines(diff)).toEqual({
      "core/x.ts": [
        { n: 4, text: "one" },
        { n: 5, text: "two" },
      ],
    });
  });

  it("name the owner from a GitHub remote", () => {
    expect(ownerOf("https://github.com/some-owner/repo")).toBe("some-owner");
    expect(ownerOf("git@github.com:some-owner/repo.git")).toBe("some-owner");
    expect(ownerOf("https://gitlab.com/a/b")).toBe("");
  });
});
