import pkg from "../../package.json";

export const SITE_ORIGIN = "https://openwizard.site";
export const DOWNLOADS_ORIGIN = "https://downloads.openwizard.site";
export const GITHUB_REPOSITORY_URL = "https://github.com/johnnybittencourt/openwizard";
export const GITHUB_RELEASES_URL = `${GITHUB_REPOSITORY_URL}/releases`;
/** Uploaded by hand beside the installers (docs/RELEASING.md): too big for the repository. */
export const FILM_URL = `${DOWNLOADS_ORIGIN}/openwizard-film.mp4`;
/** What the download buttons point to. Changing it is a release step (docs/RELEASING.md). */
export const RELEASE_VERSION = pkg.version;
