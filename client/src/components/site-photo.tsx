import type { Photo } from "@/lib/site-photos";

// React 18 only passes this attribute through in lowercase (it warns on fetchPriority),
// and its types only know the camel-case spelling, so it goes on as a plain attribute.
const FETCH_FIRST: Record<string, string> = { fetchpriority: "high" };

/**
 * One of the product photographs, at the size the page shows it.
 *
 * `sizes` says how wide it is drawn, so the browser fetches the smallest copy that
 * covers it. `focus` is the part of the frame to keep when the box around it is a
 * different shape (an object-position, so "50% 80%" keeps the lower middle).
 */
export function SitePhoto({ photo, sizes, focus, eager, className, "data-testid": testId }: {
  photo: Photo;
  sizes: string;
  focus?: string;
  /** At the top of the page: fetch it first instead of waiting for it to scroll into view. */
  eager?: boolean;
  className?: string;
  "data-testid"?: string;
}) {
  return (
    // The order matters: a browser may start fetching the moment it is given `src`, so
    // how to load and which copy to pick are set first.
    <img
      loading={eager ? "eager" : "lazy"}
      decoding={eager ? undefined : "async"}
      {...(eager ? FETCH_FIRST : null)}
      sizes={sizes}
      srcSet={photo.srcSet}
      src={photo.src}
      width={photo.width}
      height={photo.height}
      alt={photo.alt}
      className={className}
      style={focus ? { objectPosition: focus } : undefined}
      data-testid={testId}
    />
  );
}
