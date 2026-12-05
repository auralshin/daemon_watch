// Starting a run. A server that can trade answers 401 without a token, so the admin token is asked for once and the call retried.
import { api, isAuthError } from "../../api/client.ts";
import type { AgentRunRequest } from "../../api/types.ts";

/** ui/overlay.tsx withAdmin, passed in so this file loads without JSX. */
type AskAdmin = <T>(fn: () => Promise<T>, reason?: string) => Promise<T | null>;

/** null when the operator cancels the token prompt. */
export async function startRun(req: AgentRunRequest, askAdmin: AskAdmin): Promise<{ runId: string } | null> {
  try {
    return await api.agentRun(req);
  } catch (e) {
    if (!isAuthError(e)) throw e;
    return askAdmin(() => api.agentRun(req), "Runs on this server can execute trades, so starting one needs the admin token.");
  }
}
