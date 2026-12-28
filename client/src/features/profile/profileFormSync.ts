import type { Kind0Profile } from "../../types/profile";

/** The kind:0 fields the profile editors expose as inputs. Other fields (lud06,
 *  custom keys) are NOT edited here — they ride through unchanged via the
 *  read-modify-write base merge in buildProfileEvent. */
export const PROFILE_FORM_FIELDS = [
  "name",
  "display_name",
  "about",
  "picture",
  "banner",
  "nip05",
  "lud16",
  "website",
] as const;

export type ProfileFormField = (typeof PROFILE_FORM_FIELDS)[number];

/** Build the editable form object from a profile (missing fields → ""). */
export function profileToForm(profile: Kind0Profile | null | undefined): Kind0Profile {
  const form: Kind0Profile = {};
  for (const f of PROFILE_FORM_FIELDS) form[f] = profile?.[f] ?? "";
  return form;
}

/**
 * The form on a newer version of the profile: a field that the person has
 * edited keeps their text, and every other one reads as it does in `newer`.
 * One that kept its old text would be saved over what another app has written
 * since, and one that was still empty would wipe it.
 *
 * `filled` is the version the form was filled from: a field that reads
 * differently is an edit. An address that the app has guessed is none, and
 * gives way when the profile has one.
 */
export function withEdits(
  form: Kind0Profile,
  filled: Kind0Profile | null,
  newer: Kind0Profile | null,
  isNip05Guess = false,
): Kind0Profile {
  const next = profileToForm(newer);
  for (const f of PROFILE_FORM_FIELDS) {
    if (f === "nip05" && isNip05Guess && next.nip05) continue;
    if ((form[f] ?? "") !== (filled?.[f] ?? "")) next[f] = form[f] ?? "";
  }
  return next;
}

/** Do two versions read the same in the form? */
export function readsSame(a: Kind0Profile | null, b: Kind0Profile | null): boolean {
  return PROFILE_FORM_FIELDS.every((f) => (a?.[f] ?? "") === (b?.[f] ?? ""));
}
