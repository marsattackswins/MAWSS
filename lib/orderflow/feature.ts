/**
 * Measurement switch for the order-flow views.
 *
 * The panels are closed by default: no sockets, no timers, no cost (they only
 * mount when their dock panel or footer is open). The perf harness and e2e
 * runs need the tape open without a click, so `NEXT_PUBLIC_MAWS_ORDERFLOW=1`
 * (or `…=tape`) opens it at startup. It is a build-time constant, so a
 * shipped default build never sets it.
 */
export function orderflowAutoStart(): boolean {
  const value = process.env.NEXT_PUBLIC_MAWS_ORDERFLOW;
  return value === "1" || value === "tape";
}
