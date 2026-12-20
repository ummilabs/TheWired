import {
  AtSign,
  MessageCircle,
  UserPlus,
  Link2,
  HeartHandshake,
  Zap,
  RefreshCw,
  Reply,
  Heart,
  Repeat2,
  Rss,
  Disc3,
  MessagesSquare,
} from "lucide-react";
import type { NotificationType } from "@/store/slices/notificationSlice";

/** One icon and color per notification kind, shared by the bell and the toast. */
export const NOTIFICATION_ICONS: Record<NotificationType, typeof AtSign> = {
  mention: AtSign,
  dm: MessageCircle,
  follow: UserPlus,
  chat: MessageCircle,
  invite: Link2,
  friend_request: HeartHandshake,
  zap: Zap,
  music_update: RefreshCw,
  reply: Reply,
  reaction: Heart,
  repost: Repeat2,
  post: Rss,
  release: Disc3,
  thread_reply: MessagesSquare,
  space_post: Rss,
};

export const NOTIFICATION_COLORS: Record<NotificationType, string> = {
  mention: "text-primary",
  dm: "text-primary",
  follow: "text-primary-soft",
  chat: "text-soft",
  invite: "text-primary",
  friend_request: "text-primary",
  zap: "text-yellow-400",
  music_update: "text-primary",
  reply: "text-primary",
  reaction: "text-primary-soft",
  repost: "text-primary-soft",
  post: "text-primary",
  release: "text-primary",
  thread_reply: "text-soft",
  space_post: "text-soft",
};
