// Whether the main process runs from the packaged app (ADR 0067). Kept free of Electron imports
// so it can be tested.

import { isAbsolute, relative } from "node:path";

/**
 * True when the app's code sits inside the bundle's Resources folder, as package-mac.ts and
 * package-windows.mjs lay it out (Resources/app). `app.isPackaged` alone only checks that the
 * executable is not named Electron, so a development bundle renamed to AgentHerd looked packaged
 * and the host was looked for in Resources, where development has none.
 */
export function runsPackaged(isPackaged: boolean, appPath: string, resourcesPath: string): boolean {
  if (!isPackaged) return false;
  const inside = relative(resourcesPath, appPath);
  return inside !== "" && !inside.startsWith("..") && !isAbsolute(inside);
}
