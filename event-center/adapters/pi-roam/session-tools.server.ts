// Shared context for Event Center session tool handlers. The server broker resolves one per call and passes it to
// the subscription, hook and delivery handlers; credentials and the management client never leave the server facet.
import type { EventCenterClient, createAgentTools } from "@event-center/sdk";
import type { Subscription } from "./tool-schemas.ts";

/** One broker call's resolved Event Center session context. GitHub credentials are given only to hook tools. */
export type SessionTools = {
  client: EventCenterClient;
  tools: ReturnType<typeof createAgentTools>;
  consumerId: string;
  ownedSubscription(id: string): Promise<Subscription>;
  github?: { github?: string; githubUrl?: string };
};
