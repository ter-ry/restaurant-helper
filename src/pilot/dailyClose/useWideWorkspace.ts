import { useEffect, useState } from "react";

/** Matches Tailwind's `xl`: from here Daily Close is a bounded workspace with panels that scroll. */
const QUERY = "(min-width: 1280px)";

export function useWideWorkspace() {
  const [wide, setWide] = useState(() => typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(QUERY).matches);
  useEffect(() => {
    if (typeof window.matchMedia !== "function") return;
    const media = window.matchMedia(QUERY);
    const update = () => setWide(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  return wide;
}
