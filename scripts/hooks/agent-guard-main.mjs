#!/usr/bin/env node
/**
 * PreToolUse hook for AI agents (Antigravity & Claude Code).
 * Blocks editing/writing repo files and mutating git commands (commit, push,
 * merge, cherry-pick, am, apply) while the repository is checked out on `main`.
 */

import { execFileSync } from "node:child_process";
import path from "node:path";

const FILE_EDIT_TOOLS = new Set([
  "write_file",
  "edit_file",
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
]);

const SHELL_TOOLS = new Set(["run_command", "Bash"]);

const BLOCKED_GIT_SUBCOMMANDS = new Set(["commit", "push", "merge", "cherry-pick", "am", "apply"]);

function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => resolve(data));
  });
}

function getRepoContext(cwd) {
  try {
    const repoRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const branch = execFileSync("git", ["symbolic-ref", "--quiet", "--short", "HEAD"], {
      cwd: repoRoot,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    return { repoRoot, branch };
  } catch {
    return { repoRoot: null, branch: null };
  }
}

function isPathInsideRepo(targetPath, repoRoot) {
  if (!targetPath || !repoRoot) return true;
  const resolvedTarget = path.resolve(repoRoot, targetPath);
  const resolvedRoot = path.resolve(repoRoot);
  return resolvedTarget === resolvedRoot || resolvedTarget.startsWith(`${resolvedRoot}${path.sep}`);
}

function findBlockedGitCommand(commandLine) {
  if (!commandLine) return null;
  const segments = commandLine.split(/[;|&()\n]+/);
  for (const segment of segments) {
    const tokens = segment.trim().split(/\s+/).filter(Boolean);
    for (let i = 0; i < tokens.length; i += 1) {
      if (tokens[i] !== "git") continue;
      let j = i + 1;
      while (j < tokens.length) {
        const tok = tokens[j];
        if (
          tok === "-c" ||
          tok === "-C" ||
          tok === "--git-dir" ||
          tok === "--work-tree" ||
          tok === "--namespace"
        ) {
          j += 2;
          continue;
        }
        if (tok.startsWith("-")) {
          j += 1;
          continue;
        }
        if (BLOCKED_GIT_SUBCOMMANDS.has(tok)) {
          return tok;
        }
        break;
      }
    }
  }
  return null;
}

function respond(isClaude, decision, reason) {
  if (isClaude) {
    const payload = {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: decision,
        ...(reason ? { permissionDecisionReason: reason } : {}),
      },
    };
    process.stdout.write(`${JSON.stringify(payload)}\n`);
    return;
  }

  const payload = reason ? { decision, reason } : { decision };
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

async function main() {
  const raw = await readStdin();
  if (!raw.trim()) {
    process.exit(0);
  }

  let input;
  try {
    input = JSON.parse(raw);
  } catch {
    process.exit(0);
  }

  const isClaude = typeof input.tool_name === "string";
  const toolName = isClaude ? input.tool_name : (input.toolCall?.name ?? "");
  const args = isClaude ? (input.tool_input ?? {}) : (input.toolCall?.args ?? {});
  const cwd = input.cwd || process.cwd();

  const { repoRoot, branch } = getRepoContext(cwd);
  if (branch !== "main" && branch !== "master") {
    respond(isClaude, "allow");
    return;
  }

  if (FILE_EDIT_TOOLS.has(toolName)) {
    const targetPath = args.Path ?? args.file_path ?? args.notebook_path ?? "";
    if (isPathInsideRepo(targetPath, repoRoot)) {
      respond(
        isClaude,
        "deny",
        "Blocked: Current branch is 'main'. AI agents must not work directly on main. Switch to a feature branch (`git switch -c feat/<short-name>`) and retry.",
      );
      return;
    }
  }

  if (SHELL_TOOLS.has(toolName)) {
    const commandLine = args.CommandLine ?? args.command ?? "";
    const blockedSubcmd = findBlockedGitCommand(commandLine);
    if (blockedSubcmd) {
      respond(
        isClaude,
        "deny",
        `Blocked: 'git ${blockedSubcmd}' is not allowed while on '${branch}'. Switch to a feature branch (\`git switch -c feat/<short-name>\`) first.`,
      );
      return;
    }
  }

  respond(isClaude, "allow");
}

void main();
