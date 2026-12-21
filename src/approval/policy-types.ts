export type ApprovalMode = "auto" | "required" | "off";

export type ApprovalDecision =
  | "accepted"
  | "declined"
  | "cancelled"
  | "expired"
  | "invalid_response"
  | "client_error"
  | "unavailable"
  | "capacity"
  | "display_unavailable";
