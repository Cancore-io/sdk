import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { connect, type IpcClient } from '@cancore/botd/ipc/client';
import { createServer, SocketError, type BotClient } from './server';
import { socketErrorMessage } from './socket';

export { AGENT_METHODS, createServer, inventory, toolName, type BotClient } from './server';
export { DEFAULT_SOCKET, resolveSocketPath } from './socket';

export interface BotMcpOptions {
  /** Path of the cancore-botd unix socket. */
  socketPath: string;
  version?: string;
}

/** Starts the stdio MCP server proxying AGENT_METHODS to the daemon socket. */
export async function startServer(options: BotMcpOptions): Promise<void> {
  let client: Promise<IpcClient> | undefined;
  let sessionClosed = false;
  // Lazy and retried: the daemon may start after the agent, and a dead socket must not kill the MCP session.
  const getClient = async (): Promise<BotClient> => {
    // A daemon restart closes the cached socket: drop it and reconnect instead of writing into a dead one.
    // Only the call that saw this very connection die drops it, so concurrent callers share one reconnect.
    const cached = client;
    if (cached && (await cached.catch(() => undefined))?.closed && client === cached) client = undefined;
    // A tool call still in flight when the agent left must not open a socket nobody will close.
    if (sessionClosed) throw new SocketError('the MCP session is closed');
    client ??= connect(options.socketPath).catch((err) => {
      client = undefined;
      throw new SocketError(socketErrorMessage(options.socketPath, err));
    });
    return client as Promise<BotClient>;
  };
  const transport = new StdioServerTransport();
  // The stdio transport ignores EOF and the daemon socket keeps the loop alive: without this a finished agent
  // session leaves the process running and holding one of the daemon's connection slots for good.
  transport.onclose = () => {
    sessionClosed = true;
    void client?.then((c) => c.close(), () => undefined);
  };
  // 'close' follows both EOF and a read error.
  process.stdin.once('close', () => void transport.close());
  await createServer(getClient, options.version ?? '0.0.0').connect(transport);
}
