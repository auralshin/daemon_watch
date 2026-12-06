import { Activity, Suspense, lazy, useEffect, useMemo, useRef, useState, type ComponentType } from "react";
import { useAppState, useApprovals, usePortfolio } from "./api/hooks.ts";
import { useStream, useStreamStatus } from "./api/stream.ts";
import type { AppState } from "./api/types.ts";
import { searchCommands, useCommands, useRegisterCommands, type Command } from "./lib/commands.ts";
import { fmtHash, fmtSince, fmtTime, fmtUsd } from "./lib/format.ts";
import { setHlNetwork, useHlStatus } from "./lib/hl.ts";
import { marketNetwork } from "./lib/hl-core.ts";
import { venueNetwork } from "./api/parse.ts";
import { useHoldKey, useHotkeys } from "./lib/keys.ts";
import { setPrefs, usePrefs } from "./lib/prefs.ts";
import { SCREENS, navigate, useRoute, type ScreenId } from "./lib/router.ts";
import { AdminPromptHost, Button, Dialog, Flash, HoldToArm, Icon, KillSwitchDialog, Kbd, Pill, Skeleton, ToastHost, type IconName } from "./ui/index.ts";

const SCREEN_VIEWS: Record<ScreenId, ComponentType> = {
  terminal: lazy(() => import("./screens/terminal/index.tsx")),
  portfolio: lazy(() => import("./screens/portfolio/index.tsx")),
  agent: lazy(() => import("./screens/agent/index.tsx")),
  lab: lazy(() => import("./screens/lab/index.tsx")),
  mandate: lazy(() => import("./screens/mandate/index.tsx")),
  audit: lazy(() => import("./screens/audit/index.tsx")),
};
const NAV_LABELS: Record<ScreenId, string> = { terminal: "Terminal", portfolio: "Portfolio", agent: "Agent", lab: "Lab", mandate: "Mandate", audit: "Audit" };
const SCREEN_ICONS: Record<ScreenId, IconName> = { terminal: "terminal", portfolio: "portfolio", agent: "agent", lab: "lab", mandate: "mandate", audit: "audit" };

type Overlay = null | "palette" | "keys" | "kill" | "about";

export default function App() {
  const route = useRoute();
  const { data: state, error: stateError } = useAppState();
  const paused = state?.mandate?.status === "paused";
  const [overlay, setOverlay] = useState<Overlay>(null);
  const [visited, setVisited] = useState<ReadonlySet<ScreenId>>(() => new Set([route.screen]));
  if (!visited.has(route.screen)) setVisited(new Set(visited).add(route.screen));

  const hlNet = marketNetwork(state?.env.hyperliquid, state ? venueNetwork(state) : undefined);
  useEffect(() => setHlNetwork(hlNet), [hlNet]);

  useHotkeys(Object.fromEntries(SCREENS.map((s) => [s.key, () => navigate(s.id)])));
  useHotkeys({ "?": () => setOverlay("keys") });
  useHotkeys({ "mod+k": () => setOverlay((o) => (o === "palette" ? null : "palette")) }, { inInputs: true });
  useHoldKey("shift+p", 800, () => setOverlay("kill"));

  const prefs = usePrefs();
  useRegisterCommands([
    ...SCREENS.map((s) => ({ id: `go:${s.id}`, title: `Go to ${s.label}`, group: "Navigate", hint: s.key, run: () => navigate(s.id) })),
    { id: "theme", title: prefs.theme === "dark" ? "Switch to light theme" : "Switch to dark theme", group: "View", keywords: "theme dark light", run: () => setPrefs({ theme: prefs.theme === "dark" ? "light" : "dark" }) },
    { id: "pnl:red-up", title: "PnL colours: red is up", group: "View", keywords: "colour color", run: () => setPrefs({ pnl: "red-up" }) },
    { id: "pnl:cb", title: "PnL colours: colourblind safe", group: "View", keywords: "colour color blind", run: () => setPrefs({ pnl: "cb" }) },
    { id: "pnl:default", title: "PnL colours: green is up", group: "View", keywords: "colour color", run: () => setPrefs({ pnl: "default" }) },
    { id: "density", title: prefs.density === "dense" ? "Comfortable rows" : "Dense rows", group: "View", keywords: "density rows", run: () => setPrefs({ density: prefs.density === "dense" ? "comfortable" : "dense" }) },
    { id: "kill", title: paused ? "Resume agent" : "Pause agent", group: "Safety", keywords: "kill stop halt pause resume", hint: "⇧P hold", run: () => setOverlay("kill") },
    { id: "keys", title: "Keyboard shortcuts", group: "Help", hint: "?", run: () => setOverlay("keys") },
    { id: "about", title: "About and credits", group: "Help", keywords: "licence tradingview", run: () => setOverlay("about") },
  ]);

  return (
    <div className="shell" data-paused={paused || undefined}>
      <div className="brand">
        <span className="wordmark">Daemon Watch</span>
      </div>
      <nav className="topnav" aria-label="Screens">
        {SCREENS.map((s) => (
          <button key={s.id} type="button" className="nav-item" aria-current={route.screen === s.id ? "page" : undefined} onClick={() => navigate(s.id)} title={`${s.label} (${s.key})`}>
            <Icon name={SCREEN_ICONS[s.id]} size={18} />
            {NAV_LABELS[s.id]}
          </button>
        ))}
      </nav>
      <Tools state={state} stateError={stateError} paused={paused} onKill={() => setOverlay("kill")} onPalette={() => setOverlay("palette")} onKeys={() => setOverlay("keys")} onAbout={() => setOverlay("about")} />
      {paused && (
        <div className="notice notice-down" role="alert">
          <span className="grow">
            <b>Agent paused.</b> Risk-increasing actions are blocked off-chain and on-chain.
          </span>
          <Button size="sm" onClick={() => setOverlay("kill")}>
            Resume
          </Button>
        </div>
      )}
      <main className="main">
        {SCREENS.map(({ id }) => {
          if (!visited.has(id)) return null;
          const View = SCREEN_VIEWS[id];
          return (
            <Activity key={id} mode={route.screen === id ? "visible" : "hidden"}>
              <div className="screen" data-screen={id}>
                <Suspense fallback={<div className="screen-pad"><Skeleton rows={6} height={20} /></div>}>
                  <View />
                </Suspense>
              </div>
            </Activity>
          );
        })}
      </main>
      <StatusBar state={state} />
      <KillSwitchDialog open={overlay === "kill"} paused={paused} onClose={() => setOverlay(null)} />
      <CommandPalette open={overlay === "palette"} onClose={() => setOverlay(null)} />
      <ShortcutSheet open={overlay === "keys"} onClose={() => setOverlay(null)} />
      <AboutDialog open={overlay === "about"} onClose={() => setOverlay(null)} />
      <ToastHost />
      <AdminPromptHost />
    </div>
  );
}

type ToolsProps = { state: AppState | null; stateError: string | null; paused: boolean; onKill: () => void; onPalette: () => void; onKeys: () => void; onAbout: () => void };
function Tools({ state, stateError, paused, onKill, onPalette, onKeys, onAbout }: ToolsProps) {
  const prefs = usePrefs();
  const { data: pf } = usePortfolio();
  const approvals = useApprovals();
  const pending = (approvals.data ?? []).filter((a) => a.status === "pending" && a.expiresAt > Date.now()).length;
  const agent = useAgentActivity();
  const m = state?.mandate;
  const status = m?.status;
  const hlLive = state?.env.hyperliquid === "live";
  const hlTestnet = state ? marketNetwork("live", venueNetwork(state)) === "testnet" : false;
  return (
    <div className="tools">
      <div className="tools-status">
        {!state ? (
          <Pill tone={stateError ? "down" : "neutral"} dot={stateError ? true : "pulse"}>
            {stateError ? "Harness offline" : "Connecting"}
          </Pill>
        ) : (
          <>
            {hlLive && !hlTestnet ? (
              <Pill tone="down" variant="solid" title={`EVM fork, chain id ${state.chainId} · Hyperliquid live with real funds`}>
                Hyperliquid live · real funds
              </Pill>
            ) : (
              <span
                className="tools-env"
                title={`${state.env.evm === "off" ? "Paper mode (no EVM chain)" : `EVM ${state.env.evm}, chain id ${state.chainId}`} · Hyperliquid ${hlLive ? "testnet" : "paper trading"}`}
              >
                {state.env.evm === "off" ? "Paper" : `${state.env.evm === "live" ? "Live" : "Fork"} ${state.chainId}`} · Hyperliquid {hlLive ? "testnet" : "paper"}
              </span>
            )}
            {state.dryRun && (
              <Pill tone="warn" className="hide-sm" title="Dry run: actions stop after simulation and nothing is sent">
                Dry run
              </Pill>
            )}
            {status !== "active" && status !== "paused" && (
              <Pill tone="warn" dot className="hide-sm" title={m ? `mandate ${m.mandate_id} · ${m.mandateHash}` : undefined}>
                Mandate {status ?? "unknown"}
              </Pill>
            )}
            {pending > 0 && (
              <button type="button" className="badge tone-warn" onClick={() => navigate("mandate")} title="Open the Mandate screen to approve or reject">
                {pending} to approve
              </button>
            )}
            {agent && (
              <Pill dot="pulse" className="hide-sm">
                Agent running
              </Pill>
            )}
            {state.ens?.name && state.ens.error && (
              <Pill tone="warn" className="hide-sm" title={`${state.ens.name}: ${state.ens.error}`}>
                ENS error
              </Pill>
            )}
          </>
        )}
      </div>
      <span className="topbar-sep" />
      <div className="tools-nav" title="Net asset value across venues">
        <span className="label">NAV</span>
        <Flash value={pf?.navUsd ?? null}>
          <span className="num">{fmtUsd(pf?.navUsd ?? null)}</span>
        </Flash>
      </div>
      <div className="tools-icons">
        <button type="button" className="icon-btn" onClick={onPalette} title="Search commands (⌘K)" aria-label="Search commands">
          <Icon name="search" size={16} />
        </button>
        <button type="button" className="icon-btn" onClick={() => setPrefs({ theme: prefs.theme === "dark" ? "light" : "dark" })} title="Switch theme" aria-label="Switch theme">
          <Icon name={prefs.theme === "dark" ? "sun" : "moon"} size={16} />
        </button>
        <button type="button" className="icon-btn hide-sm" onClick={onKeys} title="Keyboard shortcuts (?)" aria-label="Keyboard shortcuts">
          <Icon name="keyboard" size={16} />
        </button>
        <button type="button" className="icon-btn hide-sm" onClick={onAbout} title="About and credits" aria-label="About and credits">
          <Icon name="info" size={16} />
        </button>
      </div>
      <HoldToArm onArm={onKill} label={paused ? "Resume agent" : "Pause agent"} tone={paused ? "accent" : "down"} title={paused ? "Hold to resume the agent" : "Hold 800 ms to pause the agent (or hold ⇧P)"} />
    </div>
  );
}

/** True while an agent run is streaming steps (no agent-done yet, last step under 60 s ago). */
function useAgentActivity(): boolean {
  const [run, setRun] = useState<{ id: string; at: number } | null>(null);
  useStream("agent", (s) => setRun({ id: s.runId, at: Date.now() }));
  useStream("agent-done", (d) => setRun((r) => (r && r.id === d.runId ? null : r)));
  useEffect(() => {
    if (!run) return;
    const t = setTimeout(() => setRun(null), 60_000);
    return () => clearTimeout(t);
  }, [run]);
  return run !== null;
}

function StatusBar({ state }: { state: AppState | null }) {
  const hl = useHlStatus();
  const stream = useStreamStatus();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, []);
  const m = state?.mandate;
  const inSync = m ? m.mandateFileMatches && (!m.onchainHash || m.onchainHash.toLowerCase() === m.mandateHash.toLowerCase()) : null;
  const hlLive = hl.state === "open";
  const stale = (hl.state !== "idle" && !hlLive) || stream.state === "down";
  return (
    <footer className="statusbar" data-stale={stale || undefined}>
      <span className="seg" title={hl.error ?? "Hyperliquid public WebSocket (market data)"}>
        <span className={`dot ${hlLive ? "up" : hl.state === "idle" ? "dim" : "warn"}`} data-pulse={hl.state === "reconnecting" || undefined} />
        {/* On phones a healthy link shows its name only, so the bar fits one line. */}
        <span>
          Market data {hl.network === "testnet" ? "(testnet) " : ""}
          {hlLive ? <span className="hide-sm">{hl.rttMs !== null ? `${hl.rttMs} ms` : "connected"}</span> : hl.state}
        </span>
      </span>
      <span className="seg" title="Live updates from the harness server">
        <span className={`dot ${stream.state === "open" ? "up" : stream.state === "down" ? "down" : "dim"}`} />
        <span>Harness {stream.state === "open" ? <span className="hide-sm">connected</span> : stream.state}</span>
        {stream.lastEventAt && <span className="hide-sm">· last event {fmtSince(now, stream.lastEventAt)} ago</span>}
      </span>
      {m && (
        <span className="seg" title={`mandate ${m.mandate_id} · ${m.mandateHash}${state?.ens?.name ? ` · ${state.ens.name}` : ""}${state?.env.evm === "off" ? " · paper mode (no chain)" : " · the local mandate file compared with the on-chain hash"}`}>
          <span className={`dot ${state?.env.evm === "off" ? "dim" : inSync ? "guard" : "down"}`} />
          Mandate v{m.version}
          <span className="hide-sm mono">{fmtHash(m.mandateHash)}</span>
          {state?.env.evm === "off" ? <span className="dim">paper mode</span> : <span className={inSync ? undefined : "down"}>{inSync ? "matches on-chain" : "does not match on-chain"}</span>}
        </span>
      )}
      <span className="grow" />
      <span className="seg hide-sm">{fmtTime(now, false)} UTC</span>
    </footer>
  );
}

function CommandPalette({ open, onClose }: { open: boolean; onClose: () => void }) {
  const all = useCommands();
  const [q, setQ] = useState("");
  const [sel, setSel] = useState(0);
  const results = useMemo(() => searchCommands(all, q), [all, q]);
  const listRef = useRef<HTMLUListElement>(null);
  useEffect(() => {
    if (open) {
      setQ("");
      setSel(0);
    }
  }, [open]);
  const run = (c: Command | undefined) => {
    if (!c) return;
    onClose();
    c.run(q.trim());
  };
  return (
    <Dialog open={open} onClose={onClose} title="Search commands" width={560}>
      <div className="palette">
        <input
          className="palette-input"
          data-autofocus
          placeholder="Type a command: go to audit, pause agent, buy 0.5 ETH…"
          value={q}
          onChange={(e) => {
            setQ(e.target.value);
            setSel(0);
          }}
          onKeyDown={(e) => {
            if (e.key === "ArrowDown") setSel((s) => Math.min(s + 1, results.length - 1));
            else if (e.key === "ArrowUp") setSel((s) => Math.max(s - 1, 0));
            else if (e.key === "Enter") run(results[sel]?.cmd);
            else return;
            e.preventDefault();
          }}
        />
        <ul className="palette-list" ref={listRef} role="listbox">
          {results.map((r, i) => (
            <li key={`${r.cmd.id}:${i}`} role="option" aria-selected={i === sel} onMouseEnter={() => setSel(i)} onClick={() => run(r.cmd)}>
              <span className="palette-group">{r.cmd.group ?? ""}</span>
              <span className="grow ellipsis">{r.title}</span>
              {r.cmd.hint && <Kbd>{r.cmd.hint}</Kbd>}
            </li>
          ))}
          {results.length === 0 && <li className="dim">No command matches.</li>}
        </ul>
      </div>
    </Dialog>
  );
}

const SHORTCUTS: [string, string][] = [
  ["1 – 6", "Switch screens"],
  ["⌘K / Ctrl K", "Command palette"],
  ["/", "Market search"],
  ["B / S", "Ticket side: buy or sell"],
  ["↑ / ↓", "Price field: one tick"],
  ["Enter", "Check the order against the mandate"],
  ["⌘↵ / Ctrl ↵", "Place the order (only after it passed the checks)"],
  ["Esc", "Close overlays or clear the ticket"],
  ["Hold ⇧P (800 ms)", "Pause the agent"],
  ["?", "This sheet"],
];

function ShortcutSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Dialog open={open} onClose={onClose} title="Keyboard shortcuts" width={480}>
      <dl className="shortcuts">
        {SHORTCUTS.map(([k, v]) => (
          <div key={k}>
            <dt>
              <Kbd>{k}</Kbd>
            </dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      <p className="dim t-12" style={{ marginTop: 12 }}>
        Shortcuts never fire while you type in a field or a dialog is open. Nothing destructive fires on a single key press.
      </p>
    </Dialog>
  );
}

function AboutDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  return (
    <Dialog open={open} onClose={onClose} title="About" width={480}>
      <div className="col">
        <p>
          <b>Daemon Watch</b> lets an autonomous agent trade only inside a human-signed mandate: every action passes eight checks in code and an on-chain hook.
        </p>
        <p className="muted t-12">Market data: Hyperliquid public API (mainnet). Execution: an Ethereum mainnet fork (chain 31337) and Hyperliquid paper trading.</p>
        <p className="muted t-12">
          Charts by TradingView Lightweight Charts™. Copyright (c) 2025 TradingView, Inc.{" "}
          <a href="https://www.tradingview.com/" target="_blank" rel="noreferrer noopener">
            https://www.tradingview.com/
          </a>
        </p>
        <p className="muted t-12">Fonts: Inter and Geist Mono (SIL Open Font Licence 1.1).</p>
      </div>
    </Dialog>
  );
}
