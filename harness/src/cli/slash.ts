// Slash commands of the interactive session. Routing is pure: a line maps to one command and its arguments.
export const SLASH = {
  model: "show the model, or switch: /model [provider/]model",
  login: "save a model key: /login <anthropic|openai|oss>",
  logout: "remove a saved model key: /logout <provider>",
  venues: "installed venues, their kind and whether they are enabled",
  mandate: "the signed mandate: caps, venues, hash, expiry",
  portfolio: "NAV, exposure, drawdown breaker, health factors",
  positions: "every open position",
  approvals: "held actions: /approvals [<id> approve|reject]",
  memory: "agent notes: /memory [<id> accept|reject]",
  backtest: "/backtest [strategy] [market] [days] [scenario]",
  kill: "kill switch on: only risk-reducing actions (repay, reduce-only, cancel)",
  resume: "kill switch off",
  watch: "watch mode: /watch [start|stop]; triggers in code, the agent only when one fires",
  new: "start a new conversation",
  sessions: "saved conversations: /sessions [<id> to continue one]",
  help: "this list",
  quit: "leave",
} as const;
export type SlashName = keyof typeof SLASH;
export type Routed = { name: SlashName; args: string[] } | { error: string };

/** undefined when the line is not a command. A unique prefix is enough: /pos → /positions. */
export function routeSlash(line: string): Routed | undefined {
  const t = line.trim();
  if (!t.startsWith("/")) return undefined;
  const [head, ...args] = t.slice(1).split(/\s+/).filter(Boolean);
  if (!head) return { name: "help", args: [] };
  const word = head.toLowerCase();
  if (word === "exit" || word === "q") return { name: "quit", args };
  if (Object.hasOwn(SLASH, word)) return { name: word as SlashName, args };
  const matches = (Object.keys(SLASH) as SlashName[]).filter((n) => n.startsWith(word));
  if (matches.length === 1) return { name: matches[0], args };
  return { error: matches.length ? `/${word} could be ${matches.map((m) => `/${m}`).join(" or ")}` : `unknown command /${word}; /help lists them` };
}
