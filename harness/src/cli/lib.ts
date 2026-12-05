// The package root ("mandate-harness"): the plugin SDK plus createTradingSession for embedding the agent.
export * from "../sdk/index.ts";
export { createTradingSession, listSessions, type MandateSession, type TradingSessionOptions } from "../host/session.ts";
