import type { ImgHTMLAttributes } from "react";
import { cn } from "@/lib/utils";
import { useCover } from "./useCover";

interface CoverImageProps extends Omit<ImgHTMLAttributes<HTMLImageElement>, "src" | "onError"> {
  src: string | null | undefined;
  alt: string;
}

/** A release's cover as a plain image, for places that bring their own frame.
 *  Use it (or `Artwork`) for every cover: an `<img>` with the cover's address
 *  stays empty when the release isn't public. */
export function CoverImage({ src: url, alt, className, ...rest }: CoverImageProps) {
  const { src, onError } = useCover(url);
  if (!src) return <div className={cn(className, "bg-card")} />;
  return <img {...rest} src={src} alt={alt} className={className} onError={onError} />;
}
