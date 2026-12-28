/**
 * How urgent a subscription is on a relay whose subscription cap is full, most
 * urgent first. The class decides who gets a slot, and in `RelayConnection`
 * (see `victimFor`) also who gives one up.
 *
 * - `page`: a one-shot the person is waiting on, "load more".
 * - `view`: what is on screen now: the open chat or feed, a thread, an article.
 * - `alert`: what must arrive while other things are open: DMs, background
 *   chat, key grants.
 * - `background`: standing data nobody is looking at. The default.
 * - `lookup`: small one-by-one lookups, by the dozen: profiles, engagement,
 *   embeds.
 */
export type SubClass = "page" | "view" | "alert" | "background" | "lookup";
