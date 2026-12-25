import { useCallback, useEffect, useState } from "react";
import { sanitizeNip05Input } from "@/lib/nip05Utils";
import { useAppSelector } from "@/store/hooks";
import type { Kind0Profile } from "@/types/profile";
import { useNip05Domains } from "./nip05Claim";
import { profileToForm, withEdits, type ProfileFormField } from "./profileFormSync";
import { saveProfile } from "./saveProfile";

export interface FormNotice {
  tone: "error" | "newer" | "saved";
  text: string;
}

const NEWER: FormNotice = {
  tone: "newer",
  text: "Your newest profile was not shown here yet. It is now, with your edits kept. Look it over and save again.",
};
const SAVED: FormNotice = { tone: "saved", text: "Profile saved!" };

interface FormState {
  form: Kind0Profile;
  /** The version the form was filled from. */
  filled: Kind0Profile | null;
}

/**
 * What the profile forms share: settings, the edit dialog and the onboarding.
 *
 * The fields follow the profile, which may arrive or change while the form is
 * open; those the person has edited stay as they are. Saving goes through
 * `saveProfile`, so it does not have to wait until the profile has arrived.
 *
 * All of this is one account's: AuthGate (App.tsx) unmounts the forms when the
 * account changes.
 */
export function useProfileForm({
  isNip05Guess = false,
  isNewKey = false,
}: {
  /** The address in the form is the app's guess, not typed. */
  isNip05Guess?: boolean;
  /** The key was made here a moment ago. */
  isNewKey?: boolean;
} = {}) {
  const pubkey = useAppSelector((s) => s.identity.pubkey);
  const profile = useAppSelector((s) => s.identity.profile);
  const createdAt = useAppSelector((s) => s.identity.profileCreatedAt);
  /** False while no relay has answered: the form may still be empty, or old. */
  const isLoaded = useAppSelector((s) => s.identity.profileChecked);
  const nip05Domains = useNip05Domains();

  const [{ form, filled }, setState] = useState<FormState>(() => ({
    form: profileToForm(profile),
    filled: profile && { ...profile, created_at: createdAt },
  }));
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<FormNotice | null>(null);

  /** Fill in this version, unless the form has a newer one. `asFilled`: what
   *  the fields read that are not edited. */
  const fill = useCallback(
    (version: Kind0Profile, asFilled?: Kind0Profile) =>
      setState((prev) =>
        (version.created_at ?? 0) < (prev.filled?.created_at ?? 0)
          ? prev
          : { form: withEdits(prev.form, asFilled ?? prev.filled, version, isNip05Guess), filled: version },
      ),
    [isNip05Guess],
  );

  useEffect(() => {
    if (profile) fill({ ...profile, created_at: createdAt });
  }, [profile, createdAt, fill]);

  const setForm = (update: (prev: Kind0Profile) => Kind0Profile) => {
    setState((prev) => ({ ...prev, form: update(prev.form) }));
    setNotice((prev) => (prev === SAVED ? null : prev));
  };

  const updateField = (field: ProfileFormField, value: string) =>
    setForm((prev) => ({ ...prev, [field]: field === "nip05" ? sanitizeNip05Input(value) : value }));

  /** "newer": nothing was saved, and the form shows a version now that the
   *  person has not seen yet. */
  const save = async (): Promise<FormNotice["tone"]> => {
    if (!pubkey) return "error";
    setSaving(true);
    setNotice(null);
    let outcome: FormNotice;
    try {
      const { profile: version, isSaved } = await saveProfile({ pubkey, form, filled, isNip05Guess, nip05Domains, isNewKey });
      // What was typed while this was being saved is an edit of the next version.
      fill(version, isSaved ? form : undefined);
      outcome = isSaved ? SAVED : NEWER;
    } catch (e) {
      outcome = { tone: "error", text: e instanceof Error ? e.message : "Failed to save profile" };
    }
    setNotice(outcome);
    setSaving(false);
    return outcome.tone;
  };

  return { form, setForm, updateField, save, saving, notice, isLoaded, nip05Domains };
}
