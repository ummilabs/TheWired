import { Globe, Radio, Users } from "lucide-react";
import { useAppSelector } from "@/store/hooks";
import { selectFeedSource } from "@/store/slices/feedPrefsSlice";
import { FeedMenu } from "./FeedMenu";
import { FEED_SOURCES } from "./feedSources";
import { switchFeedSource } from "./switchFeedSource";

const ICONS = { following: Users, wired: Radio, everything: Globe };

/** Says which feed this is, and switches to another one. */
export function FeedSourcePicker() {
  const source = useAppSelector(selectFeedSource);
  return (
    <FeedMenu title="Choose a feed" choices={FEED_SOURCES} icons={ICONS} value={source} onChoose={switchFeedSource} />
  );
}
