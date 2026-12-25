import { describe, it, expect } from "vitest";
import { profileToForm, readsSame, withEdits, PROFILE_FORM_FIELDS } from "../profileFormSync";

describe("profileToForm", () => {
  it("returns all form fields as empty strings for a null profile", () => {
    const form = profileToForm(null);
    for (const f of PROFILE_FORM_FIELDS) expect(form[f]).toBe("");
  });

  it("maps present fields and blanks missing ones", () => {
    const form = profileToForm({ name: "Luna", lud16: "luna@x.com" });
    expect(form.name).toBe("Luna");
    expect(form.lud16).toBe("luna@x.com");
    expect(form.about).toBe("");
  });
});

describe("withEdits", () => {
  it("fills an empty form that nobody has typed in", () => {
    const next = withEdits(profileToForm(null), null, { name: "Luna", about: "bio", lud16: "luna@x.com" });
    expect(next).toEqual(profileToForm({ name: "Luna", about: "bio", lud16: "luna@x.com" }));
  });

  it("keeps what was typed before the profile arrived, and fills the rest", () => {
    const typed = { ...profileToForm(null), name: "MyNewName" };
    const next = withEdits(typed, null, { name: "OldName", about: "real bio", lud16: "me@wallet.com" });
    expect(next).toMatchObject({ name: "MyNewName", about: "real bio", lud16: "me@wallet.com" });
  });

  it("a field that was cleared on purpose stays empty; one that another app has cleared empties here too", () => {
    const filled = { name: "Luna", about: "bio", website: "https://old.example" };
    const next = withEdits({ ...profileToForm(filled), website: "" }, filled, { name: "Luna", website: "https://new.example" });
    expect(next).toMatchObject({ name: "Luna", about: "", website: "" });
  });

  it("a field typed back to what it was is no edit", () => {
    const filled = { name: "Luna", about: "bio" };
    expect(withEdits(profileToForm(filled), filled, { name: "Luna", about: "new bio" }).about).toBe("new bio");
  });

  it("an address that the app has guessed gives way to the profile's own, a typed one does not", () => {
    const form = { ...profileToForm(null), nip05: "luna@thewired.app" };
    const newer = { nip05: "luna@own.example" };
    expect(withEdits(form, null, newer, true).nip05).toBe("luna@own.example");
    expect(withEdits(form, null, newer).nip05).toBe("luna@thewired.app");
    // With none in the profile it stays, as the person was shown it.
    expect(withEdits(form, null, {}, true).nip05).toBe("luna@thewired.app");
  });

  it("only has the fields of the form", () => {
    const next = withEdits(profileToForm(null), null, { name: "Luna", lud06: "lnurl1", created_at: 5 });
    expect(Object.keys(next).sort()).toEqual([...PROFILE_FORM_FIELDS].sort());
  });
});

describe("readsSame", () => {
  it("looks at the fields of the form, and takes a missing one for an empty one", () => {
    expect(readsSame({ name: "Luna", lud06: "a" }, { ...profileToForm({ name: "Luna" }), lud06: "b" })).toBe(true);
    expect(readsSame(null, profileToForm(null))).toBe(true);
    expect(readsSame({ name: "Luna" }, { name: "luna" })).toBe(false);
  });
});
