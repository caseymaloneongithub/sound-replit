/**
 * The product photographs (Erika Aiwen Studio, delivered 2026-11-28).
 *
 * scripts/make-site-photos.mjs writes each one at the few widths a page needs into
 * attached_assets/photos/. They are imported here one by one, so a missing file fails
 * the build instead of leaving a hole on a page. A page hands a photo to <SitePhoto>
 * with the width it is drawn at, and the browser fetches the smallest copy that covers it.
 */
import lineupBeach900 from "@assets/photos/lineup-beach-900.webp";
import lineupBeach1600 from "@assets/photos/lineup-beach-1600.webp";
import lineupBeach2400 from "@assets/photos/lineup-beach-2400.webp";
import coolerBeach700 from "@assets/photos/cooler-beach-700.webp";
import coolerBeach1200 from "@assets/photos/cooler-beach-1200.webp";
import coolerBeach2000 from "@assets/photos/cooler-beach-2000.webp";
import stackBeach700 from "@assets/photos/stack-beach-700.webp";
import stackBeach1200 from "@assets/photos/stack-beach-1200.webp";
import trayCarried700 from "@assets/photos/tray-carried-700.webp";
import trayCarried1200 from "@assets/photos/tray-carried-1200.webp";
import traysBallardLocks700 from "@assets/photos/trays-ballard-locks-700.webp";
import traysBallardLocks1200 from "@assets/photos/trays-ballard-locks-1200.webp";
import traysBallardLocks2000 from "@assets/photos/trays-ballard-locks-2000.webp";
import bonfireLife600 from "@assets/photos/bonfire-life-600.webp";
import bonfireLife1000 from "@assets/photos/bonfire-life-1000.webp";
import bonfireBeach700 from "@assets/photos/bonfire-beach-700.webp";
import bonfireBeach1200 from "@assets/photos/bonfire-beach-1200.webp";
import islandHopLife600 from "@assets/photos/island-hop-life-600.webp";
import islandHopLife1000 from "@assets/photos/island-hop-life-1000.webp";
import islandHopBeach700 from "@assets/photos/island-hop-beach-700.webp";
import islandHopBeach1200 from "@assets/photos/island-hop-beach-1200.webp";
import mistLife600 from "@assets/photos/mist-life-600.webp";
import mistLife1000 from "@assets/photos/mist-life-1000.webp";
import mistBeach700 from "@assets/photos/mist-beach-700.webp";
import mistBeach1200 from "@assets/photos/mist-beach-1200.webp";
import northzestLife600 from "@assets/photos/northzest-life-600.webp";
import northzestLife1000 from "@assets/photos/northzest-life-1000.webp";
import northzestBeach700 from "@assets/photos/northzest-beach-700.webp";
import northzestBeach1200 from "@assets/photos/northzest-beach-1200.webp";
import sunbreakLife600 from "@assets/photos/sunbreak-life-600.webp";
import sunbreakLife1000 from "@assets/photos/sunbreak-life-1000.webp";
import sunbreakBeach700 from "@assets/photos/sunbreak-beach-700.webp";
import sunbreakBeach1200 from "@assets/photos/sunbreak-beach-1200.webp";
import wildberryLife600 from "@assets/photos/wildberry-life-600.webp";
import wildberryLife1000 from "@assets/photos/wildberry-life-1000.webp";
import wildberryBeach700 from "@assets/photos/wildberry-beach-700.webp";
import wildberryBeach1200 from "@assets/photos/wildberry-beach-1200.webp";

export type Photo = {
  /** The copy a browser falls back to when it ignores srcSet. */
  src: string;
  srcSet: string;
  /** The smallest copy, for a thumbnail. */
  thumb: string;
  /** The largest copy's size, so the page can hold the photo's place before it loads. */
  width: number;
  height: number;
  alt: string;
};

/** Every frame from the shoot is 3:2, landscape or portrait. Copies run smallest to largest. */
function photo(alt: string, shape: "landscape" | "portrait", copies: [width: number, url: string][]): Photo {
  const [largest] = copies[copies.length - 1];
  return {
    alt,
    src: copies[Math.min(1, copies.length - 1)][1],
    srcSet: copies.map(([w, url]) => `${url} ${w}w`).join(", "),
    thumb: copies[0][1],
    width: largest,
    height: Math.round(shape === "landscape" ? (largest * 2) / 3 : (largest * 3) / 2),
  };
}

export const PHOTOS = {
  /** All six cans in a row on the sand. */
  lineupBeach: photo(
    "Six cans of Puget Sound Kombucha in a row on a sandy beach: Sunbreak, Wildberry, Northzest, Island Hop, Bonfire and Mist",
    "landscape",
    [[900, lineupBeach900], [1600, lineupBeach1600], [2400, lineupBeach2400]],
  ),
  /** A cooler full of cans, seen from above. */
  coolerBeach: photo(
    "A soft cooler on the sand at sunset, filled with cans of Puget Sound Kombucha",
    "landscape",
    [[700, coolerBeach700], [1200, coolerBeach1200], [2000, coolerBeach2000]],
  ),
  /** The six cans stacked three, two, one. */
  stackBeach: photo(
    "Six cans of Puget Sound Kombucha stacked in a pyramid on a beach, one of each flavor",
    "landscape",
    [[700, stackBeach700], [1200, stackBeach1200]],
  ),
  /** A tray of twelve, carried. */
  trayCarried: photo(
    "A person carrying a tray of twelve Puget Sound Kombucha cans",
    "landscape",
    [[700, trayCarried700], [1200, trayCarried1200]],
  ),
  /** Two trays as they are delivered. */
  traysBallardLocks: photo(
    "Two trays of Puget Sound Kombucha cans stacked on the steps at the Ballard Locks, with the railroad bridge behind",
    "landscape",
    [[700, traysBallardLocks700], [1200, traysBallardLocks1200], [2000, traysBallardLocks2000]],
  ),
};

export type FlavorPhotos = {
  /** The photograph Our Kombucha shows for the flavor, and the part of it to keep when the page crops it. */
  feature?: { photo: Photo; focus: string };
  /** The flavor's photographs, in the order its shop page offers them. */
  gallery: Photo[];
};

/** A flavor from the shoot: out in the world (a portrait frame), then its can on the sand (the same framing for all six). */
function shot(name: string, life: Photo, focus: string, sand: [small: string, large: string]): FlavorPhotos {
  const beach = photo(`A can of ${name} kombucha standing on the sand, the tide behind it`, "landscape", [[700, sand[0]], [1200, sand[1]]]);
  return { feature: { photo: life, focus }, gallery: [life, beach] };
}

/**
 * Each flavor's photographs, keyed by the flavor's name like FLAVOR_ACCENTS. A flavor
 * that was not in the shoot (Hummingbrew is not canned) has none, and its pages show
 * the pictures set on the Flavors admin page, as before.
 */
export const FLAVOR_PHOTOS: Record<string, FlavorPhotos> = {
  Bonfire: shot(
    "Bonfire",
    photo("A hand holding a can of Bonfire kombucha over a campfire", "portrait", [[600, bonfireLife600], [1000, bonfireLife1000]]),
    "50% 60%",
    [bonfireBeach700, bonfireBeach1200],
  ),
  "Island Hop": shot(
    "Island Hop",
    photo("Island Hop kombucha poured from the can into a glass on the beach at sunset", "portrait", [[600, islandHopLife600], [1000, islandHopLife1000]]),
    "50% 45%",
    [islandHopBeach700, islandHopBeach1200],
  ),
  Mist: shot(
    "Mist",
    photo("A hand holding up a can of Mist kombucha in front of a painted mural", "portrait", [[600, mistLife600], [1000, mistLife1000]]),
    "50% 35%",
    [mistBeach700, mistBeach1200],
  ),
  Northzest: shot(
    "Northzest",
    photo("A can of Northzest kombucha on a ledge by the water while a runner ties a shoe", "portrait", [[600, northzestLife600], [1000, northzestLife1000]]),
    "50% 75%",
    [northzestBeach700, northzestBeach1200],
  ),
  Sunbreak: shot(
    "Sunbreak",
    photo("A hand holding a can of Sunbreak kombucha up to the sun at a marina", "portrait", [[600, sunbreakLife600], [1000, sunbreakLife1000]]),
    "50% 25%",
    [sunbreakBeach700, sunbreakBeach1200],
  ),
  Wildberry: shot(
    "Wildberry",
    photo("Two hands raising cans of Wildberry kombucha on a forest trail", "portrait", [[600, wildberryLife600], [1000, wildberryLife1000]]),
    "50% 55%",
    [wildberryBeach700, wildberryBeach1200],
  ),
  // The mixed case is a little of everything, so it gets the one photograph with all six.
  Mixed: { gallery: [PHOTOS.stackBeach] },
};
