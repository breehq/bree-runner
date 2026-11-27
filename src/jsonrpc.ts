export type Id = string | number;
export type Message = { jsonrpc: "2.0"; [key: string]: unknown };
export type Request = Message & { id: Id; method: string; params?: unknown };
export type Notification = Message & { method: string; params?: unknown };
export type Response = Message & { id: Id | null; result?: unknown; error?: { code: number; message: string; data?: unknown } };

export const INTERNAL_ERROR = -32603;

const isId = (v: unknown): v is Id => typeof v === "string" || (typeof v === "number" && Number.isInteger(v));
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

export function isMessage(v: unknown): v is Message {
  return isObject(v) && v.jsonrpc === "2.0";
}

export function isRequest(m: Message): m is Request {
  return typeof m.method === "string" && isId(m.id);
}

export function isNotification(m: Message): m is Notification {
  return typeof m.method === "string" && !("id" in m);
}

export function isResponse(m: Message): m is Response {
  return !("method" in m) && "id" in m && ("result" in m || "error" in m);
}

/** A map key for a JSON-RPC id: `1` and `"1"` are different ids. */
export function idKey(id: Id | null): string {
  return JSON.stringify(id);
}

export function errorResponse(id: Id, code: number, message: string): Response {
  return { jsonrpc: "2.0", id, error: { code, message } };
}
