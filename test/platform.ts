// Platform allocation helper for native-only test contracts (issue #76).
//
// A native test is registered only on the OSes it is assigned to. The reviewed
// inventory lives in test/platform-manifest.json and is independent of this
// runtime registration; scripts/check-platform-coverage.ts verifies that every
// required test actually ran on every required OS.
//
// Tests without a platform restriction stay ordinary `test(...)` calls and are
// shared across linux, darwin and win32.
import { test as bunTest } from "bun:test";

export type Platform = "linux" | "darwin" | "win32";
export const ALL_PLATFORMS: readonly Platform[] = ["linux", "darwin", "win32"] as const;
export const CURRENT_PLATFORM: Platform =
  process.platform === "win32" ? "win32" : process.platform === "darwin" ? "darwin" : "linux";

export type PlatformTestOptions = {
  timeout?: number;
  /** A missing prerequisite on a required OS must fail coverage; keep the test registered (as skipped) instead of omitting it. */
  skip?: boolean;
  /** Documentation mirrored from the manifest: why this contract is native-only. */
  reason?: string;
};

export function testOn(
  os: readonly Platform[],
  title: string,
  fn: () => void | Promise<unknown>,
  options: number | PlatformTestOptions = {},
): void {
  const opts: PlatformTestOptions = typeof options === "number" ? { timeout: options } : options;
  if (!os.includes(CURRENT_PLATFORM)) {
    // Out-of-platform contracts are not registered, so they never appear as skips in another OS report.
    // Set XLR_LOG_PLATFORM_SKIPS=1 to print each allocation while running locally.
    if (process.env.XLR_LOG_PLATFORM_SKIPS === "1") {
      console.log(
        `platform: out-of-platform [${CURRENT_PLATFORM}] ${title} (requires ${os.join(",")})${opts.reason ? `: ${opts.reason}` : ""}`,
      );
    }
    return;
  }
  if (opts.skip) {
    (bunTest.skip as (name: string, fn: () => void | Promise<unknown>) => void)(title, fn);
    return;
  }
  if (opts.timeout !== undefined) {
    bunTest(title, fn, opts.timeout);
    return;
  }
  bunTest(title, fn);
}
