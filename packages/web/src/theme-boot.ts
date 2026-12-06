// Runs before the app so the first paint already has the right theme.
import { applyTheme, currentTheme } from "./lib/themes";

applyTheme(currentTheme());
