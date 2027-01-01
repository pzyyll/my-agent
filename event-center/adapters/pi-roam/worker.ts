// Event Center on a session's worker: this plugin registers no generic management tools, no native tool switches
// and no worker broker. Management tools come from the external Event Center /mcp server configured in Pi Roam's
// MCP settings (code-mode namespace mcp__<alias>__<tool>). Delivery stays on the server facet and the provider API.
import { defineFacet } from "@earendil-works/pi-roam/v1";

export default defineFacet(() => {});
