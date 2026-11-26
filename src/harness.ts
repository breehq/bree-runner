import { spawn, type ChildProcess } from "node:child_process";
import { Readable, Writable } from "node:stream";
import {
  client,
  ndJsonStream,
  PROTOCOL_VERSION,
  type ClientConnection,
  type Implementation,
  type InitializeResponse,
  type LoadSessionRequest,
  type LoadSessionResponse,
  type NewSessionRequest,
  type NewSessionResponse,
  type PromptRequest,
  type PromptResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionConfigOption,
  type SessionNotification,
} from "@agentclientprotocol/sdk";

export type HarnessHandlers = {
  onUpdate(params: SessionNotification): void;
  onPermission(params: RequestPermissionRequest, signal: AbortSignal): Promise<RequestPermissionResponse>;
  onExit(code: number | null, signal: NodeJS.Signals | null): void;
};

export type ClientInfo = { name: string; version: string };

/** One harness adapter process and its ACP client connection over stdio. */
export class Harness {
  private constructor(
    private readonly child: ChildProcess,
    private readonly conn: ClientConnection,
    readonly init: InitializeResponse,
  ) {}

  static async start(
    command: string[],
    cwd: string,
    env: NodeJS.ProcessEnv,
    clientInfo: ClientInfo,
    handlers: HarnessHandlers,
  ): Promise<Harness> {
    const [bin, ...args] = command;
    if (!bin) throw new Error("empty harness command");
    const child = spawn(bin, args, { cwd, env, stdio: ["pipe", "pipe", "inherit"] });
    const spawned = new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    child.once("exit", (code, signal) => handlers.onExit(code, signal));
    await spawned;

    const app = client({ name: clientInfo.name })
      .onNotification("session/update", ({ params }) => handlers.onUpdate(params))
      .onRequest("session/request_permission", ({ params, signal }) => handlers.onPermission(params, signal));

    const conn = app.connect(
      ndJsonStream(
        Writable.toWeb(child.stdin!) as WritableStream<Uint8Array>,
        Readable.toWeb(child.stdout!) as ReadableStream<Uint8Array>,
      ),
    );
    child.once("exit", () => conn.close(new Error("harness process exited")));

    try {
      const init = await conn.agent.request("initialize", {
        protocolVersion: PROTOCOL_VERSION,
        clientCapabilities: {},
        clientInfo: { name: clientInfo.name, version: clientInfo.version },
      });
      return new Harness(child, conn, init);
    } catch (err) {
      child.kill("SIGKILL");
      throw err;
    }
  }

  get alive(): boolean {
    return this.child.exitCode === null && this.child.signalCode === null;
  }

  get pid(): number | undefined {
    return this.child.pid;
  }

  get agentInfo(): Implementation | null | undefined {
    return this.init.agentInfo;
  }

  get supportsSystemPrompt(): boolean {
    const caps = this.init.agentCapabilities as { sessionCapabilities?: { systemPrompt?: unknown } } | undefined;
    return caps?.sessionCapabilities?.systemPrompt != null;
  }

  get canLoadSession(): boolean {
    return this.init.agentCapabilities?.loadSession === true;
  }

  newSession(req: NewSessionRequest): Promise<NewSessionResponse> {
    return this.conn.agent.request("session/new", req);
  }

  async loadSession(req: LoadSessionRequest): Promise<LoadSessionResponse> {
    return (await this.conn.agent.request("session/load", req)) ?? {};
  }

  prompt(req: PromptRequest): Promise<PromptResponse> {
    return this.conn.agent.request("session/prompt", req);
  }

  cancel(sessionId: string): Promise<void> {
    return this.conn.agent.notify("session/cancel", { sessionId });
  }

  async setConfigOption(sessionId: string, configId: string, value: string): Promise<SessionConfigOption[]> {
    const res = await this.conn.agent.request("session/set_config_option", { sessionId, configId, value });
    return res.configOptions;
  }

  kill(): void {
    this.conn.close();
    if (this.alive) this.child.kill("SIGKILL");
  }
}
