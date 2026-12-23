import { DOWNLOADS_ORIGIN, RELEASE_VERSION } from "./site";

/** File names as electron-builder writes them (artifactName in shared/packaging.ts). */
export const DOWNLOADS = {
  windows: `${DOWNLOADS_ORIGIN}/OpenWizard-${RELEASE_VERSION}-x64.exe`,
  macArm: `${DOWNLOADS_ORIGIN}/OpenWizard-${RELEASE_VERSION}-arm64.dmg`,
  macIntel: `${DOWNLOADS_ORIGIN}/OpenWizard-${RELEASE_VERSION}-x64.dmg`,
};
