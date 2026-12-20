import { bad, handler, ok } from "@journal/server/api";
import { MAWS_JOURNAL_PROFILES, syncMawsJournalProfile } from "@journal/server/maws-sync";
import type { LiveProfileId } from "@/lib/live/types";

/**
 * Syncs MAWS fills into the journal account of the requested trading profile
 * (Testnet or Live), or both when no profile is given.
 */
export const POST = handler(async (request: Request) => {
  const requested = new URL(request.url).searchParams.get("profile");
  if (requested !== null && !MAWS_JOURNAL_PROFILES.includes(requested as LiveProfileId)) {
    return bad("profile must be binance-testnet or binance-production");
  }
  const profiles = requested ? [requested as LiveProfileId] : [...MAWS_JOURNAL_PROFILES];
  return ok({ synced: profiles.map((profileId) => syncMawsJournalProfile(profileId)) });
});
