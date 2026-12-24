import { useState, useCallback, useEffect, useRef } from "react";
import { useParams, useNavigate } from "react-router-dom";
import { DMConversation } from "./DMConversation";
import { NewDMModal } from "./NewDMModal";
import { useAppDispatch, useAppSelector } from "@/store/hooks";
import { setActiveConversation } from "@/store/slices/dmSlice";
import { Lock, SquarePen } from "lucide-react";
import { DMAIConsentDialog } from "@/features/ai/context/DMAIConsentDialog";

export function DMView() {
  const { pubkey: routePubkey } = useParams<{ pubkey?: string }>();
  const navigate = useNavigate();
  const dispatch = useAppDispatch();
  const activeConversation = useAppSelector((s) => s.dm.activeConversation);
  const [showNewDM, setShowNewDM] = useState(false);

  // The store knows first: an open room can get another id, and the address
  // follows then.
  const activePubkey = activeConversation || routePubkey;
  const kind = useAppSelector((s) => {
    const contact = s.dm.contacts.find((c) => c.pubkey === routePubkey);
    return contact && (contact.isRoom ? "room" : "person");
  });

  const shown = useRef<{ id?: string; kind?: string }>({});
  useEffect(() => {
    const before = shown.current;
    shown.current = { id: routePubkey, kind };
    if (routePubkey !== before.id) {
      // A link, a click or Back: the address says what is open.
      if (routePubkey) dispatch(setActiveConversation(routePubkey));
    } else if (before.kind && before.kind !== kind && activeConversation !== routePubkey) {
      // The conversation was deleted, or the room has another id now.
      navigate(activeConversation ? `/dm/${activeConversation}` : "/dm", { replace: true });
    }
  }, [routePubkey, kind, activeConversation, dispatch, navigate]);

  // Clear activeConversation when leaving the DM view entirely.
  // Without this, new messages from this person raise no notification: the
  // conversation still counts as the one being viewed.
  useEffect(() => {
    return () => {
      shown.current = {};
      dispatch(setActiveConversation(null));
    };
  }, [dispatch]);

  const handleSelectContact = useCallback(
    (pubkey: string) => {
      dispatch(setActiveConversation(pubkey));
      navigate(`/dm/${pubkey}`);
    },
    [dispatch, navigate],
  );

  const handleBack = useCallback(() => {
    dispatch(setActiveConversation(null));
    navigate("/dm");
  }, [dispatch, navigate]);

  return (
    <div className="flex flex-1 overflow-hidden">
      <DMAIConsentDialog />
      {activePubkey ? (
        <DMConversation partnerPubkey={activePubkey} onBack={handleBack} />
      ) : (
        <div className="flex flex-1 items-center justify-center">
          <div className="text-center">
            <Lock size={32} className="mx-auto mb-3 text-muted" />
            <h2 className="text-lg font-semibold text-heading">
              Direct Messages
            </h2>
            <p className="mt-1 text-sm text-muted max-w-sm">
              End-to-end encrypted messages using NIP-17.
            </p>
            <button
              onClick={() => setShowNewDM(true)}
              className="mt-4 inline-flex items-center gap-2 rounded-xl bg-primary/15 px-4 py-2 text-sm font-medium text-primary hover:bg-primary/25 transition-colors"
            >
              <SquarePen size={15} />
              Start a conversation
            </button>
            <NewDMModal
              open={showNewDM}
              onClose={() => setShowNewDM(false)}
              onSelect={handleSelectContact}
            />
          </div>
        </div>
      )}
    </div>
  );
}
