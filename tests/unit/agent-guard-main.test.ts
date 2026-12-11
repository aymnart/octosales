import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

import { afterAll, beforeAll, describe, expect, it } from "vitest";

const GUARD_PATH = path.resolve(process.cwd(), "scripts/hooks/agent-guard-main.mjs");

interface AntigravityResult {
  decision: "allow" | "deny";
  reason?: string;
}

interface ClaudeResult {
  hookSpecificOutput: {
    hookEventName: string;
    permissionDecision: "allow" | "deny";
    permissionDecisionReason?: string;
  };
}

function runGuard(payload: unknown): AntigravityResult | ClaudeResult {
  const out = execFileSync("node", [GUARD_PATH], {
    input: JSON.stringify(payload),
    encoding: "utf8",
  });
  return JSON.parse(out.trim()) as AntigravityResult | ClaudeResult;
}

function git(cwd: string, ...args: string[]) {
  execFileSync("git", args, {
    cwd,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
    stdio: "ignore",
  });
}

describe("agent-guard-main.mjs", () => {
  let tmpDir: string;
  let mainRepo: string;
  let featRepo: string;
  let masterRepo: string;
  let outsideDir: string;
  let symlinkIntoMain: string;

  beforeAll(() => {
    tmpDir = realpathSync(mkdtempSync(path.join(os.tmpdir(), "agent-guard-main-")));
    mainRepo = path.join(tmpDir, "repo-main");
    featRepo = path.join(tmpDir, "repo-feat");
    masterRepo = path.join(tmpDir, "repo-master");
    outsideDir = path.join(tmpDir, "outside");

    mkdirSync(mainRepo);
    mkdirSync(path.join(mainRepo, "apps/web"), { recursive: true });
    writeFileSync(path.join(mainRepo, "README.md"), "# main\n");
    git(mainRepo, "init", "-q", "-b", "main");
    git(mainRepo, "add", ".");
    git(mainRepo, "commit", "-q", "-m", "init");

    mkdirSync(featRepo);
    writeFileSync(path.join(featRepo, "README.md"), "# feat\n");
    git(featRepo, "init", "-q", "-b", "main");
    git(featRepo, "add", ".");
    git(featRepo, "commit", "-q", "-m", "init");
    git(featRepo, "switch", "-q", "-c", "feat/work");

    mkdirSync(masterRepo);
    writeFileSync(path.join(masterRepo, "README.md"), "# master\n");
    git(masterRepo, "init", "-q", "-b", "master");
    git(masterRepo, "add", ".");
    git(masterRepo, "commit", "-q", "-m", "init");

    mkdirSync(outsideDir);
    symlinkIntoMain = path.join(outsideDir, "link-to-main");
    symlinkSync(mainRepo, symlinkIntoMain);
  });

  afterAll(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("denies Antigravity file edits on main and master", () => {
    const resMain = runGuard({
      cwd: mainRepo,
      toolCall: { name: "edit_file", args: { Path: path.join(mainRepo, "README.md") } },
    }) as AntigravityResult;
    expect(resMain.decision).toBe("deny");

    const resMaster = runGuard({
      cwd: masterRepo,
      toolCall: { name: "write_file", args: { Path: path.join(masterRepo, "new.ts") } },
    }) as AntigravityResult;
    expect(resMaster.decision).toBe("deny");
  });

  it("denies Claude file edits targeting a main repo even when cwd is on a feature branch or outside", () => {
    const resFromOutside = runGuard({
      cwd: outsideDir,
      tool_name: "Edit",
      tool_input: { file_path: path.join(mainRepo, "README.md") },
    }) as ClaudeResult;
    expect(resFromOutside.hookSpecificOutput.permissionDecision).toBe("deny");

    const resFromFeat = runGuard({
      cwd: featRepo,
      tool_name: "Write",
      tool_input: { file_path: path.join(symlinkIntoMain, "README.md") },
    }) as ClaudeResult;
    expect(resFromFeat.hookSpecificOutput.permissionDecision).toBe("deny");
  });

  it("allows file edits on a feature branch or outside any main repo", () => {
    const resFeat = runGuard({
      cwd: featRepo,
      toolCall: { name: "write_file", args: { Path: path.join(featRepo, "ok.ts") } },
    }) as AntigravityResult;
    expect(resFeat.decision).toBe("allow");

    const resOutside = runGuard({
      cwd: mainRepo,
      toolCall: { name: "write_file", args: { Path: path.join(outsideDir, "artifact.md") } },
    }) as AntigravityResult;
    expect(resOutside.decision).toBe("allow");

    const resRelEscape = runGuard({
      cwd: path.join(mainRepo, "apps/web"),
      toolCall: { name: "write_file", args: { Path: "../../../outside/escape.md" } },
    }) as AntigravityResult;
    expect(resRelEscape.decision).toBe("allow");
  });

  it("blocks mutating git commands on main including -C, cd, /usr/bin/git, subshells, and reset/rebase/revert", () => {
    const cases: Array<{ cwd: string; cmd: string }> = [
      { cwd: mainRepo, cmd: "git commit -m 'nope'" },
      { cwd: mainRepo, cmd: "git push origin main" },
      { cwd: mainRepo, cmd: "git reset --hard HEAD~1" },
      { cwd: mainRepo, cmd: "git rebase other" },
      { cwd: mainRepo, cmd: "git revert HEAD" },
      { cwd: mainRepo, cmd: "/usr/bin/git commit -m 'full path'" },
      { cwd: mainRepo, cmd: `bash -c "git commit -m 'subshell'"` },
      { cwd: featRepo, cmd: `git -C "${mainRepo}" commit -m "cross repo"` },
      { cwd: outsideDir, cmd: `cd "${mainRepo}" && git push` },
    ];

    for (const c of cases) {
      const res = runGuard({
        cwd: c.cwd,
        toolCall: { name: "run_command", args: { CommandLine: c.cmd } },
      }) as AntigravityResult;
      expect(res.decision, `expected deny for: ${c.cmd}`).toBe("deny");
    }
  });

  it("allows read-only git commands, branch switching on main, and git commits in feature repos", () => {
    const allowed: Array<{ cwd: string; cmd: string }> = [
      { cwd: mainRepo, cmd: "git status && git diff" },
      { cwd: mainRepo, cmd: "git switch -c feat/new-branch" },
      { cwd: featRepo, cmd: "git commit -m 'ok on feat'" },
      { cwd: mainRepo, cmd: `git -C "${featRepo}" commit -m "commit in feat repo"` },
    ];

    for (const c of allowed) {
      const res = runGuard({
        cwd: c.cwd,
        toolCall: { name: "run_command", args: { CommandLine: c.cmd } },
      }) as AntigravityResult;
      expect(res.decision, `expected allow for: ${c.cmd}`).toBe("allow");
    }
  });
});
