// What the gate that keeps the browser off the home network says when it
// doesn't open an address, and the note it leaves about it. The gate
// (home-network.ts) writes the note; the agent's tabs (web-only.cjs, which
// Playwright loads by itself) and the run's log read it.
"use strict";

/** Why an address wasn't opened, in words for the agent. "home" is the gate at work; the rest are ordinary failures. */
const NOT_OPENED = {
  home: "Not opened: it's an address on this computer or the home network, and the agent's browser opens sites on the internet only. Go on without it.",
  not_found: "This site wasn't found: its name has no address.",
  no_answer: "This site didn't answer.",
};

/** One line for each address: the reason, then the host. */
const noteLine = (why, host) => `${why} ${host}\n`;

const readNote = (text) =>
  text
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const [why, host] = line.split(" ");
      return { why, host };
    });

module.exports = { NOT_OPENED, noteLine, readNote };
