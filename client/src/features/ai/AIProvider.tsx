import { useEffect } from "react";
import { useAppSelector } from "@/store/hooks";
import { selectFeatureEnabled, FEATURE_AI } from "@/store/slices/featuresSlice";
import {
  loadProvidersForAccount,
  resetLLMManager,
} from "./engine/llmManager";
import { loadConversationsForAccount } from "./conversationActions";
import { loadWebSearchKey, resetWebSearch } from "./tools/webSearch";
import { abortAllTurns } from "./engine/streamRunner";
import { initManagedEngine, teardownManagedEngine } from "./engine/managedEngine";

/**
 * Effect-only root: while the AI feature is on, holds the active account's AI
 * providers (from the keychain) and conversations (from IndexedDB), and puts
 * the keys, the turns and the built-in engine away when that ends.
 */
export function AIProvider() {
  const pubkey = useAppSelector((s) => s.identity.pubkey);
  const aiEnabled = useAppSelector(selectFeatureEnabled(FEATURE_AI));

  useEffect(() => {
    // Any account change (login, logout, switch) must stop in-flight turns first
    // so a late finish can't write the previous account's reply into the new one.
    // The cleanup does it, with all the rest: logging out and switching accounts
    // take the whole shell away, and this with it, so a branch for "nobody is
    // signed in" would never run.
    if (!pubkey || !aiEnabled) return;
    let current = true;

    // The built-in engine registers itself as a provider, so it follows the
    // account's own providers (desktop only; a no-op on the web).
    void loadProvidersForAccount(pubkey).then(() => {
      if (current) void initManagedEngine();
    });
    void loadConversationsForAccount(pubkey);
    void loadWebSearchKey(pubkey);

    return () => {
      current = false;
      abortAllTurns();
      // Decrypted API keys leave memory and in-flight probes stop dispatching
      // (audit #96). Conversations/prefs are non-secret and persist untouched,
      // matching the Features-tab copy.
      resetLLMManager();
      resetWebSearch();
      // A disabled feature runs nothing: stop the built-in engine too.
      teardownManagedEngine();
    };
  }, [pubkey, aiEnabled]);

  return null;
}
