# Rules for Claude

**Never merge a pull request, push to `main`, or force-push.** Open a PR from a branch and stop there: merging is Stef's decision, every time. A "yes" to a change is approval to make the PR, not to merge it. This includes `gh pr merge`, the REST merge endpoint (`PUT /repos/.../pulls/N/merge`), auto-merge, and pushing a branch straight to `main`.

`.claude/settings.json` denies these commands as a backstop; this rule applies however the command is phrased.
