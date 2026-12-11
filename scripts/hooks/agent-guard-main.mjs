#!/usr/bin/env node
/**
 * PreToolUse hook for AI agents (Antigravity & Claude Code).
 * Blocks editing/writing repo files and mutating git commands while the
 * targeted repository checkout is on `main` or `master`.
 */

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const FILE_EDIT_TOOLS = new Set([
  "write_file",
  "edit_file",
  "Write",
  "Edit",
  "MultiEdit",
  "NotebookEdit",
]);

const SHELL_TOOLS = new Set(["run_command", "Bash"]);

const BLOCKED_GIT_SUBCOMMANDS = new Set([
  "commit",
  "push",
  "merge",
  "cherry-pick",
  "am",
  "apply",
  "revert",
  "rebase",
  "reset",
]);

const GIT_FLAGS_WITH_ARG = new Set([
  "-c",
  "-C",
  "--git-dir",
  "--work-tree",
  "--namespace",
  "--super-prefix",
  "--config-env",
]);

const SHELL_WRAPPERS = new Set(["sh", "bash", "zsh", "dash"]);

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

/**
 * Resolve the nearest existing directory ancestor for a target path, canonicalized via realpath.
 */
export function findExistingAncestor(targetPath) {
  let current = path.resolve(targetPath);
  while (true) {
    if (fs.existsSync(current)) {
      const real = fs.realpathSync(current);
      const stat = fs.statSync(real);
      return stat.isDirectory() ? real : path.dirname(real);
    }
    const parent = path.dirname(current);
    if (parent === current) {
      return null;
    }
    current = parent;
  }
}

/**
 * Inspect the git repository root and current branch for a given directory.
 */
export function getRepoContext(dir) {
  if (!dir) return { repoRoot: null, branch: null };
  try {
    const rawRoot = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const repoRoot = fs.existsSync(rawRoot) ? fs.realpathSync(rawRoot) : rawRoot;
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

/**
 * Check whether `targetPath` resolves inside `repoRoot`, accounting for `cwd` and symlinks.
 */
export function isPathInsideRepo(targetPath, repoRoot, cwd = process.cwd()) {
  if (!targetPath || !repoRoot) return true;
  const resolvedTarget = path.resolve(cwd, targetPath);
  const ancestor = findExistingAncestor(resolvedTarget);
  const canonicalRoot = fs.existsSync(repoRoot) ? fs.realpathSync(repoRoot) : path.resolve(repoRoot);

  if (!ancestor) {
    return (
      resolvedTarget === canonicalRoot || resolvedTarget.startsWith(`${canonicalRoot}${path.sep}`)
    );
  }

  // Re-attach the non-existent tail onto the canonical existing ancestor
  const canonicalTarget = fs.existsSync(resolvedTarget)
    ? fs.realpathSync(resolvedTarget)
    : ancestor;

  return (
    canonicalTarget === canonicalRoot || canonicalTarget.startsWith(`${canonicalRoot}${path.sep}`)
  );
}

/**
 * Split a shell command into segments (on unquoted `;`, `&&`, `||`, `|`, `&`, newlines, parens),
 * returning tokenized arguments per segment with quotes stripped.
 */
function splitShellSegments(commandLine) {
  const segments = [];
  let tokens = [];
  let current = "";
  let inToken = false;
  let quote = null;

  const pushToken = () => {
    if (inToken) {
      tokens.push(current);
      current = "";
      inToken = false;
    }
  };
  const pushSegment = () => {
    pushToken();
    if (tokens.length > 0) {
      segments.push(tokens);
      tokens = [];
    }
  };

  for (let i = 0; i < commandLine.length; i += 1) {
    const ch = commandLine[i];

    if (quote) {
      if (ch === "\\" && quote === '"' && i + 1 < commandLine.length) {
        current += commandLine[i + 1];
        i += 1;
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      current += ch;
      continue;
    }

    if (ch === "\\" && i + 1 < commandLine.length) {
      current += commandLine[i + 1];
      inToken = true;
      i += 1;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inToken = true;
      continue;
    }
    if (/\s/.test(ch)) {
      pushToken();
      continue;
    }
    if (ch === ";" || ch === "\n" || ch === "|" || ch === "&" || ch === "(" || ch === ")") {
      pushSegment();
      if ((ch === "|" || ch === "&") && commandLine[i + 1] === ch) {
        i += 1;
      }
      continue;
    }

    current += ch;
    inToken = true;
  }

  pushSegment();
  return segments;
}

function stripCommandPrefixes(tokens) {
  let idx = 0;
  while (idx < tokens.length) {
    const tok = tokens[idx];
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(tok)) {
      idx += 1;
      continue;
    }
    if (tok === "command" || tok === "env") {
      idx += 1;
      while (idx < tokens.length && tokens[idx].startsWith("-")) {
        idx += 1;
      }
      continue;
    }
    break;
  }
  return tokens.slice(idx);
}

/**
 * Find any blocked git invocations in a shell command along with their target directory.
 */
export function findBlockedGitCalls(commandLine, initialCwd = process.cwd()) {
  const blocked = [];
  if (!commandLine) return blocked;

  let activeDir = initialCwd;
  const segments = splitShellSegments(commandLine);

  for (const rawTokens of segments) {
    const tokens = stripCommandPrefixes(rawTokens);
    if (tokens.length === 0) continue;

    const cmdBase = path.basename(tokens[0]);

    // Track `cd <dir>` across chained commands
    if (cmdBase === "cd" && tokens[1] && !tokens[1].startsWith("-")) {
      activeDir = path.resolve(activeDir, tokens[1]);
      continue;
    }

    // Recurse into `sh -c "..."`, `bash -c "..."`, etc.
    if (SHELL_WRAPPERS.has(cmdBase)) {
      const cIdx = tokens.findIndex((t, i) => i > 0 && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(t));
      if (cIdx !== -1 && tokens[cIdx + 1]) {
        blocked.push(...findBlockedGitCalls(tokens[cIdx + 1], activeDir));
      }
      continue;
    }

    if (cmdBase !== "git") continue;

    let targetDir = activeDir;
    let j = 1;
    while (j < tokens.length) {
      const tok = tokens[j];
      if (tok === "-C" && tokens[j + 1]) {
        targetDir = path.resolve(targetDir, tokens[j + 1]);
        j += 2;
        continue;
      }
      if (tok.startsWith("-C") && tok.length > 2) {
        targetDir = path.resolve(targetDir, tok.slice(2));
        j += 1;
        continue;
      }
      if ((tok === "--git-dir" || tok === "--work-tree") && tokens[j + 1]) {
        targetDir = path.resolve(activeDir, tokens[j + 1]);
        j += 2;
        continue;
      }
      if (tok.startsWith("--git-dir=") || tok.startsWith("--work-tree=")) {
        const val = tok.slice(tok.indexOf("=") + 1);
        if (val) targetDir = path.resolve(activeDir, val);
        j += 1;
        continue;
      }
      if (GIT_FLAGS_WITH_ARG.has(tok)) {
        j += 2;
        continue;
      }
      if (tok.startsWith("-")) {
        j += 1;
        continue;
      }
      if (BLOCKED_GIT_SUBCOMMANDS.has(tok)) {
        blocked.push({ subcommand: tok, targetDir });
      }
      break;
    }
  }

  return blocked;
}

function isProtectedBranch(branch) {
  return branch === "main" || branch === "master";
}

/**
 * Evaluate a Claude Code or Antigravity PreToolUse hook payload.
 */
export function evaluateHookInput(input, repoContextFn = getRepoContext) {
  const isClaude = typeof input.tool_name === "string";
  const toolName = isClaude ? input.tool_name : (input.toolCall?.name ?? "");
  const args = isClaude ? (input.tool_input ?? {}) : (input.toolCall?.args ?? {});
  const cwd = input.cwd || process.cwd();

  if (FILE_EDIT_TOOLS.has(toolName)) {
    const targetPath = args.Path ?? args.file_path ?? args.notebook_path ?? "";
    const resolvedTarget = targetPath ? path.resolve(cwd, targetPath) : path.resolve(cwd);
    const probeDir = findExistingAncestor(resolvedTarget) ?? cwd;
    const { repoRoot, branch } = repoContextFn(probeDir);

    if (
      isProtectedBranch(branch) &&
      (!targetPath || isPathInsideRepo(resolvedTarget, repoRoot, cwd))
    ) {
      return {
        isClaude,
        decision: "deny",
        reason: `Blocked: Target path is inside branch '${branch}'. AI agents must not edit files directly on ${branch}. Switch to a feature branch (\`git switch -c feat/<short-name>\`) and retry.`,
      };
    }
    return { isClaude, decision: "allow" };
  }

  if (SHELL_TOOLS.has(toolName)) {
    const commandLine = args.CommandLine ?? args.command ?? "";
    const calls = findBlockedGitCalls(commandLine, cwd);
    for (const call of calls) {
      const probeDir = findExistingAncestor(call.targetDir) ?? cwd;
      const { branch } = repoContextFn(probeDir);
      if (isProtectedBranch(branch)) {
        return {
          isClaude,
          decision: "deny",
          reason: `Blocked: 'git ${call.subcommand}' is not allowed while on '${branch}'. Switch to a feature branch (\`git switch -c feat/<short-name>\`) first.`,
        };
      }
    }
  }

  return { isClaude, decision: "allow" };
}

function respond({ isClaude, decision, reason }) {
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

  respond(evaluateHookInput(input));
}

const isEntrypoint =
  process.argv[1] &&
  import.meta.url === pathToFileURL(fs.realpathSync(process.argv[1])).href;

if (isEntrypoint) {
  void main();
}
