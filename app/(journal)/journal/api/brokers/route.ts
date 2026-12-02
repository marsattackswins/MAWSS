import { listBrokers } from "@journal/server/sync";
import { handler, ok } from "@journal/server/api";

/** Broker roster straight from @luxalgo/broker-sdk — the connect form renders itself. */
export const GET = handler(() => ok({ brokers: listBrokers() }));
