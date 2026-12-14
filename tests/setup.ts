import { beforeEach } from "vitest";
import { SOURCE_MIN_INTERVAL_MS, resetUpstreamLimits } from "@/src/sources/shared/limits";

// e-Sbírka is reached through the registered API only (src/sources/esbirka.ts),
// so every test starts with a key configured; a test about the missing key
// deletes it itself.
beforeEach(() => {
  process.env.ESBIRKA_API_KEY ??= "test-key";
});

// In production the requests to a paced source start a set time apart
// (src/sources/shared/limits.ts). Tests are not paced unless pacing is what
// they test (tests/upstream-limits.test.ts sets its own): a scan of fifteen
// mocked pages should not take two real seconds, nor outrun a test's fake clock.
beforeEach(() => {
  resetUpstreamLimits({}, Object.fromEntries(Object.keys(SOURCE_MIN_INTERVAL_MS).map((source) => [source, 0])));
});
