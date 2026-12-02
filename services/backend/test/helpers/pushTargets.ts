import { pushService } from "../../src/services/pushService.js";

/**
 * A push is only queued for an account that has somewhere to send it
 * (pushService.hasTargets): a test about WHAT gets queued gives its
 * recipients a phone first. Call from a `beforeEach` or at the top of a test
 * (the harness truncates app.* between tests).
 */
export async function givePhone(...pubkeys: string[]): Promise<void> {
  for (const pubkey of pubkeys) {
    await pushService.registerDevice({
      pubkey,
      provider: "expo",
      token: `ExponentPushToken[seed${pubkey.slice(0, 14)}]`,
      platform: "ios",
    });
  }
}
