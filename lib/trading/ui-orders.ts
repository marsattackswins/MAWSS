import { useLiveStore } from "@/lib/live/store";
import { dispatchSubmitOrder } from "@/lib/trading/dispatch";

/**
 * UI-originated order submission (live Testnet or Production, depending on
 * the connected broker).
 *
 * clientOrderId is MANDATORY for every UI submission: generate ONE UUID per
 * user submit action (newClientOrderId) and reuse that same id if the action
 * is retried, so replay protection can deduplicate it on the exchange side.
 */
export type UiOrderInput = {
  symbol: string;
  side: "buy" | "sell";
  type: "market" | "limit" | "stop";
  price: number;
  qty: number;
  /** Mandatory idempotency key. */
  clientOrderId: string;
};

export function newClientOrderId(): string {
  return crypto.randomUUID();
}

let submitInFlight = false;

/**
 * Single-flight guard: while the first submission is in flight, every other
 * submit call (double-click, second menu item, keyboard shortcut) is dropped
 * before a clientOrderId can be generated and sent. Returns false when the
 * call was dropped. The flag is held in the live store too so submit buttons
 * can be disabled until the first request resolves.
 */
export function submitOrderFromUi(input: UiOrderInput): boolean {
  if (submitInFlight || useLiveStore.getState().orderSubmitting) return false;
  submitInFlight = true;
  useLiveStore.getState().setOrderSubmitting(true);
  void dispatchSubmitOrder(input).finally(() => {
    submitInFlight = false;
    useLiveStore.getState().setOrderSubmitting(false);
  });
  return true;
}
