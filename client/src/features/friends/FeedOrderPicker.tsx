import { BarChart3, Clock, TrendingUp } from "lucide-react";
import { useAppSelector } from "@/store/hooks";
import { selectFeedSource } from "@/store/slices/feedPrefsSlice";
import { FeedMenu } from "./FeedMenu";
import { FEED_ORDERS, shownFeedOrder } from "./feedOrders";
import { switchFeedOrder } from "./switchFeedOrder";

const ICONS = {
  live: Clock,
  algorithm: TrendingUp,
  "top-6h": BarChart3,
  "top-24h": BarChart3,
  "top-7d": BarChart3,
};

/** For the notes of Everything, where the server makes other orders: says which
 *  one is on screen, and switches to another. */
export function FeedOrderPicker() {
  const source = useAppSelector(selectFeedSource);
  const available = useAppSelector((s) => s.feed.ranked === "available");
  const order = useAppSelector((s) => shownFeedOrder(s, "notes"));
  if (source !== "everything" || !available) return null;
  return (
    <FeedMenu
      title="Choose an order"
      choices={FEED_ORDERS}
      icons={ICONS}
      value={order}
      onChoose={switchFeedOrder}
      hint="Live is newest first, from your relays. The other orders are made on The Wired's server and are the same for everyone."
    />
  );
}
