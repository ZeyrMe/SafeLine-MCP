/** Resources contain only the permitted, normalized representation retained by the host. */
export type ResourceKind = "text" | "json" | "binary";

export interface ResourceCandidate {
  readonly path: string;
  readonly kind: ResourceKind;
  readonly mimeType: string;
  readonly bytes: Uint8Array;
}

export interface ResourceReference {
  readonly path: string;
  readonly uri: string;
  readonly kind: ResourceKind;
  readonly mimeType: string;
  readonly bytes: number;
  readonly expiresAt: number;
}

/** Offsets count decoded stored bytes. Each Base64 chunk is independently decodable. */
export interface ResourceChunk {
  readonly uri: string;
  readonly kind: ResourceKind;
  readonly mimeType: string;
  readonly encoding: "base64";
  readonly data: string;
  readonly offset: number;
  readonly nextOffset: number;
  readonly total: number;
  readonly eof: boolean;
}

export interface ResourceFact {
  readonly action: "admission" | "read" | "release";
  readonly outcome: "accepted" | "refused" | "success" | "unavailable" | "expired" | "closed";
  readonly bytes: number;
  readonly count: number;
  readonly kind?: ResourceKind;
}

export type ResourceObserver = (fact: ResourceFact) => void;

export type ResourceDetection =
  | { readonly decision: "keep" }
  | {
      readonly decision: "omit";
      readonly reason: "invalid_media" | "unsupported_media" | "unsafe_media" | "media_budget";
    }
  | {
      readonly decision: "offload";
      readonly kind: "text" | "binary";
      readonly mimeType: string;
      readonly bytes: Uint8Array;
    };
