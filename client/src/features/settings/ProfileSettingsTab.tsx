import { useState, useRef, useId } from "react";
import { Button } from "../../components/ui/Button";
import { Spinner } from "../../components/ui/Spinner";
import { ImageUpload } from "../../components/ui/ImageUpload";
import { useAutoResize } from "../../hooks/useAutoResize";
import { ProfileDisplaySection } from "./ProfileDisplaySection";
import { ListeningSection } from "@/features/status/ListeningSection";
import { sanitizeNip05Username } from "../../lib/nip05Utils";
import { Nip05DomainChoice } from "../profile/Nip05DomainChoice";
import { ProfileFormNotice } from "../profile/ProfileFormNotice";
import type { ProfileFormField } from "../profile/profileFormSync";
import { useProfileForm } from "../profile/useProfileForm";

const FIELDS: { key: ProfileFormField; label: string }[] = [
  { key: "name", label: "Username" },
  { key: "display_name", label: "Display Name" },
  { key: "about", label: "About" },
  { key: "nip05", label: "NIP-05 Identifier" },
  { key: "lud16", label: "Lightning Address" },
  { key: "website", label: "Website" },
];

export function ProfileSettingsTab() {
  const { form, updateField, save, saving, notice, isLoaded, nip05Domains } = useProfileForm();
  const fieldId = useId();

  const aboutRef = useRef<HTMLTextAreaElement>(null);
  useAutoResize(aboutRef, form.about ?? "", 200);
  const [avatarUploading, setAvatarUploading] = useState(false);
  const [bannerUploading, setBannerUploading] = useState(false);
  const uploading = avatarUploading || bannerUploading;

  return (
    <div className="mx-auto w-full max-w-lg space-y-4">
    <div className="rounded-xl border border-border bg-panel p-4">
      <h3 className="mb-3 text-sm font-semibold text-heading">
        Profile Information
      </h3>

      <div className="space-y-3">
        <ImageUpload
          value={form.picture ?? ""}
          onChange={(url) => updateField("picture", url)}
          onUploadingChange={setAvatarUploading}
          context={{ kind: "public" }}
          label="Avatar"
          placeholder="Drop avatar image or click to upload"
          shape="circle"
        />

        <ImageUpload
          value={form.banner ?? ""}
          onChange={(url) => updateField("banner", url)}
          onUploadingChange={setBannerUploading}
          context={{ kind: "public" }}
          label="Banner"
          placeholder="Drop banner image or click to upload"
          shape="banner"
        />

        {FIELDS.map(({ key, label }) => (
          <div key={key}>
            <label htmlFor={`${fieldId}-${key}`} className="mb-1 block text-xs text-soft">
              {label}
            </label>
            {key === "about" ? (
              <textarea
                id={`${fieldId}-${key}`}
                ref={aboutRef}
                value={form[key] ?? ""}
                onChange={(e) => updateField(key, e.target.value)}
                className="w-full resize-none overflow-hidden rounded-xl border border-border bg-field px-3 py-2 text-sm text-heading focus:border-primary focus:outline-none transition-colors"
                rows={2}
              />
            ) : (
              <input
                id={`${fieldId}-${key}`}
                type="text"
                value={form[key] ?? ""}
                onChange={(e) => updateField(key, e.target.value)}
                className="w-full rounded-xl border border-border bg-field px-3 py-2 text-sm text-heading focus:border-primary focus:outline-none transition-colors"
              />
            )}
            {key === "nip05" && (
              <Nip05DomainChoice
                value={form.nip05 ?? ""}
                domains={nip05Domains}
                fallbackName={sanitizeNip05Username(form.name ?? "")}
                onChange={(next) => updateField("nip05", next)}
              />
            )}
          </div>
        ))}
      </div>

      <ProfileFormNotice notice={notice} />

      <div className="mt-4 flex items-center justify-end gap-3">
        {!isLoaded && (
          <span className="text-xs text-muted">Loading your current profile…</span>
        )}
        <Button onClick={() => void save()} disabled={saving || uploading}>
          {saving ? <Spinner size="sm" /> : uploading ? "Uploading…" : "Save Profile"}
        </Button>
      </div>
    </div>

    <ProfileDisplaySection />
    <ListeningSection />
    </div>
  );
}
