export type UpstreamProtocol = "chat" | "responses" | "messages" | "gemini";

export interface UpstreamTarget {
  url: string;
  protocol: UpstreamProtocol;
}

export interface ProviderModel {
  id: string;
  free: boolean;
  supported: boolean; // routable by this router version (chat-completions only)
}
