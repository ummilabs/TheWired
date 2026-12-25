import { INDEXER_RELAYS } from "@/lib/nostr/constants";
import { buildProfileEvent } from "@/lib/nostr/eventBuilder";
import { takeOwnProfile } from "@/lib/nostr/loginFlow";
import { changeOwnList, whileSignedIn } from "@/lib/nostr/ownListRelays";
import { signAndPublish } from "@/lib/nostr/publish";
import { EVENT_KINDS } from "@/types/nostr";
import type { Kind0Profile } from "@/types/profile";
import { claimNip05ForSave } from "./nip05Claim";
import { readsSame, withEdits } from "./profileFormSync";
import { parseProfile } from "./profileParser";

export interface ProfileToSave {
  pubkey: string;
  form: Kind0Profile;
  /** The version the form was filled from. */
  filled: Kind0Profile | null;
  /** The address in the form is the app's guess, not typed. */
  isNip05Guess?: boolean;
  /** The domains this server serves names on. */
  nip05Domains: readonly string[];
  /** The key was made here a moment ago. */
  isNewKey?: boolean;
}

/**
 * Save the profile (kind 0) from one of its forms.
 *
 * The profile is one event that says everything, and other apps write it too.
 * A form that was opened before the profile had arrived is empty, and one that
 * has been open for a while is old. So the edits are made on the newest
 * version, read right before (changeOwnList), and what the form does not show
 * is kept.
 *
 * Resolves with the newest version. If that one says something the person has
 * not seen in the form, nothing is saved (`isSaved` is false): they look at it
 * first. Rejects with a message for them.
 */
export async function saveProfile({
  pubkey,
  form,
  filled,
  isNip05Guess,
  nip05Domains,
  isNewKey,
}: ProfileToSave): Promise<{ profile: Kind0Profile; isSaved: boolean }> {
  /** An address on one of the server's domains verifies only once its name is
   *  registered, so that comes before the publish. */
  const claimName = async (next: Kind0Profile, current?: string) => {
    const problem = await whileSignedIn(pubkey, claimNip05ForSave(next.nip05 ?? "", nip05Domains, current));
    if (problem) throw new Error(problem);
  };

  if (isNewKey && !filled) {
    // There is no other version, and a relay that is down must not stop
    // somebody at their first steps.
    await claimName(form);
    const first = await signAndPublish(buildProfileEvent(pubkey, form));
    await takeOwnProfile(pubkey, first);
    return { profile: parseProfile(first) ?? form, isSaved: true };
  }

  let unseen = null as Kind0Profile | null;
  const saved = await changeOwnList({
    pubkey,
    kind: EVENT_KINDS.METADATA,
    needsOwnRelay: true,
    extraRelays: INDEXER_RELAYS,
    change: async (base) => {
      const published = base && parseProfile(base);
      // One that nobody can read gives way to the one in the form.
      const newest = published ?? filled;
      const next = withEdits(form, filled, newest, isNip05Guess);
      unseen = readsSame(next, form) ? null : newest;
      if (unseen) return null;
      await claimName(next, newest?.nip05);
      const tags = base?.tags ?? [];
      // Not built anew: nothing is signed if a relay has this version.
      if (published && readsSame(next, published)) return { tags, content: base.content };
      return { tags, content: buildProfileEvent(pubkey, next, newest ?? undefined).content };
    },
    adopt: (list) => void takeOwnProfile(pubkey, list),
  });
  if (unseen) return { profile: unseen, isSaved: false };
  return { profile: (saved && parseProfile(saved)) ?? form, isSaved: true };
}
