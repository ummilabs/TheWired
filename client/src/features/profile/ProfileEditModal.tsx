import { useState, useRef } from "react";
import { X } from "lucide-react";
import { Button } from "../../components/ui/Button";
import { Modal, ModalTitle } from "../../components/ui/Modal";
import { withModalBoundary } from "@/components/ui/withModalBoundary";
import { Spinner } from "../../components/ui/Spinner";
import { ImageUpload } from "../../components/ui/ImageUpload";
import { useAutoResize } from "../../hooks/useAutoResize";
import { sanitizeNip05Username } from "../../lib/nip05Utils";
import { Nip05DomainChoice } from "./Nip05DomainChoice";
import { ProfileFormNotice } from "./ProfileFormNotice";
import { useProfileForm } from "./useProfileForm";

interface ProfileEditModalProps {
  onClose: () => void;
}

function ProfileEditModalInner({ onClose }: ProfileEditModalProps) {
  const { form, updateField, save, saving, notice, isLoaded, nip05Domains } = useProfileForm();

  const aboutRef = useRef<HTMLTextAreaElement>(null);
  useAutoResize(aboutRef, form.about ?? "", 200);
  const [avatarUploading, setAvatarUploading] = useState(false);
  const [bannerUploading, setBannerUploading] = useState(false);
  const uploading = avatarUploading || bannerUploading;

  const handleSave = async () => {
    if ((await save()) === "saved") onClose();
  };

  return (
    <Modal open onClose={onClose}>
      <div className="w-full max-w-md max-h-[90vh] overflow-y-auto rounded-2xl card-glass p-8">
        <div className="mb-4 flex items-center justify-between">
          <ModalTitle className="text-lg font-bold text-heading">Edit Profile</ModalTitle>
          <Button variant="ghost" size="sm" onClick={onClose}>
            <X size={18} />
          </Button>
        </div>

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

          {(
            [
              ["name", "Username"],
              ["display_name", "Display Name"],
              ["about", "About"],
              ["nip05", "NIP-05 Identifier"],
              ["lud16", "Lightning Address"],
              ["website", "Website"],
            ] as const
          ).map(([field, label]) => (
            <div key={field}>
              <label className="mb-1 block text-xs text-soft">
                {label}
              </label>
              {field === "about" ? (
                <textarea
                  ref={aboutRef}
                  value={form[field] ?? ""}
                  onChange={(e) => updateField(field, e.target.value)}
                  className="w-full resize-none overflow-hidden rounded-xl border border-border bg-field px-3 py-2 text-sm text-heading focus:border-primary/30 focus:outline-none transition-colors"
                  rows={2}
                />
              ) : (
                <input
                  type="text"
                  value={form[field] ?? ""}
                  onChange={(e) => updateField(field, e.target.value)}
                  className="w-full rounded-xl border border-border bg-field px-3 py-2 text-sm text-heading focus:border-primary/30 focus:outline-none transition-colors"
                />
              )}
              {field === "nip05" && (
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

        <div className="mt-4 flex items-center justify-end gap-2">
          {!isLoaded && (
            <span className="mr-auto text-xs text-muted">Loading current profile…</span>
          )}
          <Button variant="secondary" onClick={onClose}>
            Cancel
          </Button>
          <Button onClick={handleSave} disabled={saving || uploading}>
            {saving ? <Spinner size="sm" /> : uploading ? "Uploading…" : "Save"}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

export const ProfileEditModal = withModalBoundary(ProfileEditModalInner, "profile-edit");
