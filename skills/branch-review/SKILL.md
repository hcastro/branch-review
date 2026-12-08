---
name: branch-review
description: Opens and keeps a local PR-style branch review pane in sync with the coding conversation in cmux, including when implementation moves to another Git worktree. Use before editing code in a local Git checkout and when changing the active worktree. Also use when the user wants to inspect their changes, get a review command, open a comparison in the browser, or export a review as HTML. Excludes review of a teammate's pull request.
---

# branch-review

`branch-review` is a full-screen terminal UI for reviewing a diff before it reaches GitHub. In local cmux, `--follow` opens a review pane for the conversation and points it at the current worktree. The skill also provides commands for manual comparisons, browser snapshots, and HTML exports.

## Follow the coding conversation in cmux

Run this short-lived launcher after choosing the worktree for implementation and before making edits.

```sh
branch-review --follow '/absolute/path/to/worktree'
```

Pass the active worktree's root. Codex supplies the conversation ID in `CODEX_THREAD_ID`. In another harness, use `--session ID` when that harness supplies a stable ID for the conversation. Use `--base REF` when the user specified the comparison base. Outside a cmux terminal, the launcher needs access to the local cmux socket. Pass `--workspace ID` if the user named a cmux workspace UUID. Otherwise, a launcher outside cmux opens a dedicated **Branch Review** workspace.

Run the launcher again if implementation moves to a different worktree or the comparison base changes. A branch checkout in the same worktree and ordinary edits, staging, and commits are picked up by watch mode. Leave the pane open for the user to review between turns. When the launcher succeeds there is no command for the user to copy or run.

If the launcher cannot connect or no conversation ID is available, continue the task and use the manual workflow when the user needs a review. Run the full-screen UI only in a user-facing terminal. Tool calls can use `--follow` or `--export-html`, which return control. Use `git diff` to inspect the code yourself.

## Manual review commands

Copy this checklist and work through it:

```
branch-review command:
- [ ] 1. Pick the repo path
- [ ] 2. Pick the comparison
- [ ] 3. Run the script
- [ ] 4. Reply with the command and the state report's summary
```

### 1. Pick the repo path

The repo path is the file or directory you pass to the script. It decides which checkout the review covers. Pick the first of these that applies:

1. A path the user named ("review the changes in `frontend`").
2. A file you wrote or edited in this session. Pass the file path as is. The script walks up to the git root.
3. The session's working directory, when nothing else points anywhere.

Two cases catch agents out:

- **The working directory is often not a repo.** In a folder of sibling checkouts, it's the parent. Use an edited file's path instead.
- **A worktree is its own checkout.** Work done in `<repo>.worktrees/<name>` shows only when you pass a path inside that worktree. The main checkout shows none of it.

If the script reports "not inside a git repository" and you have no edited file to point at, ask the user which repo to review.

### 2. Pick the comparison

| The user wants | Arguments |
| --- | --- |
| Everything just built (the default) | none |
| Only uncommitted edits | `HEAD HEAD` |
| A named branch against its detected base | `BRANCH` |
| A named branch against a chosen base | `BRANCH BASE` |

When the user wants to read the review in the browser ("review the code in the browser", "open the diff in the browser"), also pass `--browser`, whatever the comparison. See [Flags](#flags).

With no arguments, the review covers `HEAD` plus the working tree against the detected base. Commits made during the task and edits not yet committed show together, the way a pull request would show them. Narrow it only when the user asks.

A ref resolves locally first and then as `origin/<ref>`, so a base the user never checked out still works. When the user describes a branch instead of naming it ("that login branch"), find its exact name with `git -C REPO_DIR branch --all --list '*login*'` and pass that name. `REPO_DIR` is the repo path, or the folder that holds it when the repo path is a file, since `git -C` needs a directory.

### 3. Run the script

The script ships in this skill's folder, the base directory shown when the skill loads. Below, `<skill-dir>` stands for that folder. Always run the script by that full path. Never run it by a path relative to the working directory, because the repo under review can hold a file at the same relative path.

Run exactly this:

```bash
"<skill-dir>/scripts/review-command.sh" REPO_PATH [BRANCH] [BASE] [FLAG...]
```

Replace the following:

- `REPO_PATH`: the path from step 1.
- `BRANCH`: the ref to review. Pass `HEAD` when you set only `BASE`.
- `BASE`: the ref to compare against. Leave it out to let `branch-review` detect it.
- `FLAG`: a flag from [Flags](#flags), such as `--no-watch`. The script puts it in the command it copies. Leave it out unless the user describes the problem it solves.

For example:

```bash
"<skill-dir>/scripts/review-command.sh" src/api/auth.ts               # a file path, resolved to its repo root
"<skill-dir>/scripts/review-command.sh" ~/code/app HEAD HEAD          # uncommitted edits only
"<skill-dir>/scripts/review-command.sh" ~/code/app feat/login main    # a branch against a base
"<skill-dir>/scripts/review-command.sh" ~/code/app --no-watch         # a frozen snapshot
"<skill-dir>/scripts/review-command.sh" ~/code/app --browser          # the review page in the browser, no UI
```

The script prints the command on stdout and a state report on stderr. The report names the repo, the branch, the base and the counts of commits and changed files. It warns when the range is empty or when `branch-review` or `git-delta` is missing from `PATH`. A hint that `ffmpeg` or `ffprobe` is missing needs no action. The command runs in POSIX shells and zsh.

Every run replaces the clipboard, so run the script once per reply. When the script exits non-zero, it copied nothing. Read its message, fix the input and run it again. Never write the command by hand to get past an error.

The script refuses a repo path or ref name that holds control or invisible characters, such as newlines, tabs, escapes, bidi controls and zero-width characters. Its message shows each one escaped, as `\x1b` or `\u202e`. Tell the user which name holds it and stop. Write the name in its escaped form, as in `feat/\u202espoof`, because the raw character acts in the user's terminal too. Don't rename anything.

### 4. Reply

Use this template. Put the command first, in its own fenced block. Then write one line on what it covers, taken from the state report.

````
```sh
cd '/Users/me/code/app' && branch-review
```

Copied to your clipboard. Reviews 7 changed files on `feat/login` against `origin/main`, from 2 commits and 4 uncommitted entries.
````

Take the file count from the report's `in review` line, and the commits and uncommitted entries from its `commits` and `uncommitted` lines.

- Name commits only when there are some, and uncommitted entries likewise: "Reviews 3 changed files on `main` against `main`, from 3 uncommitted entries."
- For `HEAD HEAD`, the review holds uncommitted edits only: "Reviews 2 uncommitted files on `feat/login`."
- A review of a named branch covers that branch's commits only. Leave uncommitted entries out.
- When the report says a count is unknown, say that instead of giving a number.
- Say "Copied to your clipboard" only when the report says the copy worked.

Add nothing else, such as a key list or a feature tour. The UI explains itself.

For a `--browser` command, say what it does in place of "Reviews": "Copied to your clipboard. Opens the 3 uncommitted files on `main` as one page in your browser, then exits." Add that the page is a snapshot, so the user runs the command again after more edits.

## Changes in several repos

Count the files you changed in each repo this session, or run `git -C REPO status --short` in each. Never run the script to count, because each run replaces the clipboard. Run it once, for the repo with the most changed files, and reply with that command. Under it, list each other repo with its path, so the user can ask for it next. Never join several `cd ... && branch-review` commands into one line. The UI runs until the user quits it with `q`, `Esc` or Ctrl-C, so only the first would open.

## A page without the UI

When the user wants the review as an HTML file to keep, share or open later, run the CLI yourself with `--export-html`. It builds the same review, writes the page, prints a summary and exits.

```bash
cd REPO_ROOT && branch-review [BRANCH] [BASE] --export-html OUT_DIR
```

Replace the following:

- `REPO_ROOT`: the output of `git -C REPO_DIR rev-parse --show-toplevel`, with `REPO_DIR` as in step 2. Don't run the script to find it, because the script replaces the clipboard.
- `BRANCH` and `BASE`: the comparison from step 2.
- `OUT_DIR`: a directory outside the repo, such as your scratchpad. A page written inside the repo shows up as an untracked file in the next review. The CLI creates the directory when it's missing.

The directory gets `index.html` and `links.json`. A later run replaces the two files it wrote before and refuses to write over any other file. On a failure it prints a one-line reason and exits 1. Reply with the full path of `index.html` and the summary's file count. Add `--json` to get the report as JSON in place of the summary, for example to read which links won't resolve on GitHub.

## Flags

The default command fits nearly every review. Pass a flag to the script only when the user describes the problem it solves. The script refuses any other flag.

- `--browser`: open the review page straight in the browser, where `r` would open it (a cmux split, or the default browser), then exit with no UI. Pass it when the user wants to review in the browser. The script refuses it beside `--watch` or `--watch-poll`, since the page is one snapshot.
- `--no-watch`: a frozen snapshot, for when an agent is still writing files and the live view would churn. Watch mode is on by default in an interactive terminal.
- `--watch-poll`: poll for changes, for network mounts and container bind mounts where file events never arrive.
- `--no-animations`: no transitions, for slow or remote terminals.
- `--no-images`: image, SVG and video files show as plain diffs, for previews that misbehave in a terminal.

Two fixes are environment variables the script can't carry:

- `BRANCH_REVIEW_IMAGES=blocks`: block previews in place of pictures, for a terminal that claims image support and draws images wrong.
- `BRANCH_REVIEW_PREVIEW=off`: no Preview, the markdown page that `v` draws inside the review, for a terminal where that page draws wrong.

Put the variable before `branch-review` in the command the script printed, as in `cd '/Users/me/code/app' && BRANCH_REVIEW_IMAGES=blocks branch-review`, and tell the user the clipboard holds the command without it.
