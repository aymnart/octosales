# Local Testing Resource Limits (MANDATORY)

On this machine (16 CPU cores / 15 GiB RAM), running Vitest or TypeScript uncapped across the full ~4,500+ test suite triggers out-of-memory (OOM) system crashes.

**You MUST follow these rules whenever running tests or checks locally:**

1. **Never run uncapped full-suite commands locally:**
   - Do **NOT** run `pnpm test:unit`, `pnpm cercas`, or `pnpm gov:verify` without capping workers.
   - Never let Vitest spawn 16 parallel workers on this machine.
2. **Always run targeted tests or cap workers to `--maxWorkers=2`:**
   - Prefer single-file or pattern-filtered runs:
     ```bash
     pnpm vitest run path/to/file.test.ts
     pnpm vitest run -t "test name"
     ```
   - When running broader suites (like `cercas`), always cap workers:
     ```bash
     pnpm cercas --maxWorkers=2
     ```
3. **Avoid full-repo `pnpm typecheck` locally** (`tsconfig.typecheck.json` exceeds 6 GiB heap across all test files); run targeted checks or rely on GitHub Actions CI for the full matrix.
