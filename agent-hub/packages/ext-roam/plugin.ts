// The maker of the plugin's names: each is `agent-hub.roam.<short>` (plugin names, writing-plugins.md step 1).
// A module of its own that imports nothing of the plugin's, so every file declaring a name imports it without a cycle.

import { plugin } from "@earendil-works/pi-roam/v1";

/** The maker of the Agent Hub plugin's names. */
export const roamHubPlugin = plugin("agent.hub.roam");
