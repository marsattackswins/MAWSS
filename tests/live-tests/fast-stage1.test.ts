import { describe, test, expect, beforeEach } from "@jest/globals";

import { resetClockForTests } from "@/lib/server/binance/clock";
import { FAST_CLOCK_REUSE_MS, syncFastClock } from "@/lib/server/binance/fast/clock";
import { readWithRetry } from "@/lib/server/binance/fast/retry";
import {
  beginFastConnect,
  fastConnectTiming,
  markFastConnect,
  resetFastConnectTimingForTests,
} from "@/lib/server/binance/fast/timing";
import { TransportTimeoutError } from "@/lib/server/binance/transport";
import type { BinanceRestClient } from "@/lib/server/binance/rest";
import { persistenceProfileFromConfig } from "@/lib/server/profile/context";
import { freshEnv, makeCfg } from "./helpers";

describe("fast connect stage 1", () => {
  beforeEach(() => {
    resetClockForTests();
    resetFastConnectTimingForTests();
    freshEnv(makeCfg({ fastExecution: true }));
  });

  test("readWithRetry retries timeouts twice then succeeds", async () => {
    let calls = 0;
    const value = await readWithRetry(
      "time",
      async () => {
        calls += 1;
        if (calls < 3) throw new TransportTimeoutError("http://x/fapi/v1/time");
        return 7;
      },
      { sleep: async () => undefined },
    );
    expect(value).toBe(7);
    expect(calls).toBe(3);
  });

  test("readWithRetry gives a clear error after two retries", async () => {
    let calls = 0;
    await expect(
      readWithRetry(
        "account",
        async () => {
          calls += 1;
          throw new TransportTimeoutError("http://x/fapi/v2/account");
        },
        { sleep: async () => undefined },
      ),
    ).rejects.toThrow("Binance account read failed after 3 attempts");
    expect(calls).toBe(3);
  });

  test("readWithRetry does not retry exchange rejections", async () => {
    class Rejection extends Error {}
    let calls = 0;
    await expect(
      readWithRetry(
        "time",
        async () => {
          calls += 1;
          throw new Rejection("rejected");
        },
        { sleep: async () => undefined },
      ),
    ).rejects.toThrow("rejected");
    expect(calls).toBe(1);
  });

  test("fast clock reuses a stored offset for 5 minutes and takes one sample", async () => {
    const cfg = makeCfg({ fastExecution: true });
    let fetches = 0;
    const rest = {
      getTime: async () => {
        fetches += 1;
        return { serverTime: Date.now() + 200 };
      },
    } as unknown as BinanceRestClient;
    const profile = persistenceProfileFromConfig(cfg);

    const first = await syncFastClock(rest, undefined, profile);
    expect(fetches).toBe(1);
    expect(first.samples).toBe(1);

    const second = await syncFastClock(rest, undefined, profile);
    expect(fetches).toBe(1);
    expect(second.offsetMs).toBe(first.offsetMs);

    const refined = await syncFastClock(rest, undefined, profile, { reuseIfFresh: false });
    expect(fetches).toBe(2);
    expect(refined.samples).toBe(1);
    expect(FAST_CLOCK_REUSE_MS).toBe(5 * 60 * 1000);
  });

  test("fast timing records the first mark and durations since click", () => {
    beginFastConnect("binance-testnet", 1000);
    markFastConnect("orderChannelReady", 1200);
    markFastConnect("dataLoaded", 1500);
    markFastConnect("orderChannelReady", 9999);
    const timing = fastConnectTiming();
    expect(timing?.durations.orderChannelReady).toBe(200);
    expect(timing?.durations.dataLoaded).toBe(500);
  });
});
