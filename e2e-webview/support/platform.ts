import path from 'node:path';
import fs from 'node:fs';

const CRATE = 'forwardemail-desktop';

export function resolveAppBinary(): string {
  if (process.env.TAURI_E2E_BINARY) {
    return path.resolve(process.env.TAURI_E2E_BINARY);
  }

  const target = process.env.TAURI_TARGET;
  const repoRoot = path.resolve(process.cwd(), '..');
  const binaryName = process.platform === 'win32' ? `${CRATE}.exe` : CRATE;

  // Cargo writes to target/<triple>/debug when --target is passed and the
  // triple differs from the host. On some CI configurations (notably the
  // macos-15-intel runner with --target x86_64-apple-darwin matching the
  // host triple) the output lands at target/debug instead. Probe both.
  const candidates = [
    ...(target ? [path.join(repoRoot, 'src-tauri', 'target', target, 'debug', binaryName)] : []),
    path.join(repoRoot, 'src-tauri', 'target', 'debug', binaryName),
  ];

  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) return candidate;
  }

  throw new Error(
    [
      `Tauri debug binary not found. Searched:`,
      ...candidates.map((c) => `  - ${c}`),
      `Build it first from the repo root:`,
      `  VITE_E2E=1 pnpm tauri build --debug --no-bundle --features webdriver${target ? ` --target ${target}` : ''}`,
      `(plain "cargo build" produces a binary with no embedded frontendDist —`,
      ` use the tauri CLI so index.html is registered.)`,
      `Or set TAURI_E2E_BINARY to an explicit path.`,
    ].join('\n'),
  );
}

// Runners whose web engine cannot isolate the email frame, so the app offers
// only the Forward Email sign-in there (Login.svelte, frame-isolation-probe.ts).
// CI names the runner in E2E_RUNNER. This used to list linux-22, macos-x64 and
// macos-arm64, but their probe only failed because the CSP refused the frame
// script from an opaque origin (fixed in 29e613b0). Every CI engine now passes
// the probe, so the list is empty. Add a runner back only if its engine really
// cannot run the opaque frame.
const ONE_STEP_SIGN_IN_RUNNERS: string[] = [];

/** Whether this runner's app should offer custom servers at sign-in. */
export function offersCustomServers(): boolean {
  return !ONE_STEP_SIGN_IN_RUNNERS.includes(process.env.E2E_RUNNER ?? '');
}
