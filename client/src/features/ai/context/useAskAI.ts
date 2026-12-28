/**
 * Hook returning an `askAI(context)` callback for any "Ask AI" affordance. It
 * stages the context and navigates to the AI tab. Passing `null` is a no-op so
 * call sites can forward a builder result directly (builders return null when
 * their source isn't loaded).
 */
import { useCallback } from "react";
import { useNavigate } from "react-router-dom";
import { useAppSelector } from "@/store/hooks";
import { selectFeatureEnabled, FEATURE_AI } from "@/store/slices/featuresSlice";
import type { AIContext } from "@/types/ai";
import type { NostrEvent } from "@/types/nostr";
import { isEncryptedSpaceContent } from "./aiContext";
import { sendToAI } from "./sendToAI";

export function useAskAI(): (context: AIContext | null) => void {
  const navigate = useNavigate();
  return useCallback(
    (context: AIContext | null) => {
      if (!context) return;
      sendToAI(context);
      navigate("/");
    },
    [navigate],
  );
}

/**
 * Whether "Ask AI" is offered for an event or a space (by id): not while the
 * feature is off, and never for content of an encrypted space.
 */
export function useCanAskAI(about: NostrEvent | string): boolean {
  return useAppSelector(selectFeatureEnabled(FEATURE_AI)) && !isEncryptedSpaceContent(about);
}
