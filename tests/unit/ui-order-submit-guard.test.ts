/**
 * UI double-submit guard: a second submit while the first request is in flight
 * must be dropped before a second clientOrderId can be dispatched.
 */

import { useLiveStore } from "@/lib/live/store";

jest.mock("@/lib/trading/dispatch", () => ({
  dispatchSubmitOrder: jest.fn(),
}));

import { dispatchSubmitOrder } from "@/lib/trading/dispatch";
import { submitOrderFromUi } from "@/lib/trading/ui-orders";

const mockedDispatch = dispatchSubmitOrder as jest.MockedFunction<typeof dispatchSubmitOrder>;

test("a double-click sends one order and disables submission until it resolves", async () => {
  useLiveStore.setState({ orderSubmitting: false });
  let release!: (value: { ok: boolean }) => void;
  mockedDispatch.mockImplementation(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );

  const input = {
    symbol: "BTCUSDT",
    side: "buy" as const,
    type: "market" as const,
    price: 50000,
    qty: 0.001,
  };

  const first = submitOrderFromUi({ ...input, clientOrderId: "id-1" });
  const second = submitOrderFromUi({ ...input, clientOrderId: "id-2" });

  expect(first).toBe(true);
  expect(second).toBe(false);
  expect(mockedDispatch).toHaveBeenCalledTimes(1);
  expect(mockedDispatch).toHaveBeenCalledWith(expect.objectContaining({ clientOrderId: "id-1" }));
  expect(useLiveStore.getState().orderSubmitting).toBe(true);

  release({ ok: true });
  await Promise.resolve();
  await Promise.resolve();

  expect(useLiveStore.getState().orderSubmitting).toBe(false);
  // Once the first request resolved, a new click is accepted again.
  mockedDispatch.mockResolvedValueOnce({ ok: true });
  expect(submitOrderFromUi({ ...input, clientOrderId: "id-3" })).toBe(true);
  expect(mockedDispatch).toHaveBeenCalledTimes(2);
  await Promise.resolve();
  await Promise.resolve();
  expect(useLiveStore.getState().orderSubmitting).toBe(false);
});
