import type { McpServer } from "@agentclientprotocol/sdk/experimental/v2";
import type { HarnessName } from "./config.js";

export type HarnessMcp = { env: NodeJS.ProcessEnv; servers: McpServer[] };

/**
 * Gives each harness the session's tool-call timeout, so a call waiting for a
 * person's approval isn't abandoned and retried. Codex's ACP adapter can't set
 * `tool_timeout_sec`, so its HTTP servers go through `CODEX_CONFIG` instead.
 */
export function harnessMcp(harness: HarnessName, servers: McpServer[], timeoutS: number | null, env: NodeJS.ProcessEnv): HarnessMcp {
  if (timeoutS === null) return { env, servers };
  if (harness === "claude-code") {
    const ms = String(timeoutS * 1000);
    return { env: { ...env, MCP_TOOL_TIMEOUT: ms, CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: ms }, servers };
  }
  const http = servers.filter((s): s is Extract<McpServer, { type: "http" }> => "type" in s && s.type === "http");
  if (http.length === 0) return { env, servers };
  const config = codexConfig(env.CODEX_CONFIG);
  const existing = isObject(config.mcp_servers) ? config.mcp_servers : {};
  const added = Object.fromEntries(
    http.map((s) => [
      s.name,
      {
        url: s.url,
        http_headers: Object.fromEntries((s.headers ?? []).map((h) => [h.name, h.value])),
        tool_timeout_sec: timeoutS,
      },
    ]),
  );
  return {
    env: { ...env, CODEX_CONFIG: JSON.stringify({ ...config, mcp_servers: { ...existing, ...added } }) },
    servers: servers.filter((s) => !http.includes(s as Extract<McpServer, { type: "http" }>)),
  };
}

function codexConfig(raw: string | undefined): Record<string, unknown> {
  if (!raw) return {};
  const parsed: unknown = JSON.parse(raw);
  if (!isObject(parsed)) throw new Error("CODEX_CONFIG must be a JSON object");
  return parsed;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
