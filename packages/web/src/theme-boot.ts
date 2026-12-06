// Runs first in the bundle, before React renders; index.css covers the moment before (system dark mode).
import { applyTheme, currentTheme } from "./lib/themes";

applyTheme(currentTheme());
