/**
 * A prompt acknowledgement is not a turn end. A terminal parent cycle while
 * detached children exist is not final: child settlement must be followed by
 * the resumed parent's next terminal cycle.
 */
export type OmpSettlementPhase =
  | "idle"
  | "prompted"
  | "agent"
  | "awaiting_children"
  | "awaiting_resumed_parent"
  | "settled";

export interface OmpSettlementState {
  readonly phase: OmpSettlementPhase;
  readonly sawAgent: boolean;
  readonly liveChildIds: ReadonlySet<string>;
}

export type OmpSettlementDecision =
  | { readonly _tag: "continue"; readonly state: OmpSettlementState }
  | {
      readonly _tag: "settle";
      readonly state: OmpSettlementState;
      readonly status: "completed" | "interrupted" | "failed" | "cancelled";
    };

export function idleOmpSettlement(): OmpSettlementState {
  return { phase: "idle", sawAgent: false, liveChildIds: new Set() };
}

export function beginOmpPrompt(state: OmpSettlementState): OmpSettlementState {
  if (
    state.phase === "agent" ||
    state.phase === "awaiting_children" ||
    state.phase === "awaiting_resumed_parent"
  ) {
    return state;
  }
  return { ...state, phase: "prompted", sawAgent: false };
}

export function noteOmpAgentStart(state: OmpSettlementState): OmpSettlementState {
  return {
    phase: state.phase === "settled" ? "settled" : "agent",
    sawAgent: true,
    liveChildIds: state.liveChildIds,
  };
}

export function noteOmpChildStart(state: OmpSettlementState, childId: string): OmpSettlementState {
  if (state.liveChildIds.has(childId) || state.phase === "settled") return state;
  const liveChildIds = new Set(state.liveChildIds);
  liveChildIds.add(childId);
  const phase =
    state.phase === "awaiting_children"
      ? "awaiting_children"
      : state.phase === "idle"
        ? "agent"
        : state.phase;
  return { ...state, phase: phase === "prompted" ? "agent" : phase, sawAgent: true, liveChildIds };
}

export function noteOmpChildSettled(
  state: OmpSettlementState,
  childId: string,
): OmpSettlementDecision {
  if (!state.liveChildIds.has(childId)) return { _tag: "continue", state };
  const liveChildIds = new Set(state.liveChildIds);
  liveChildIds.delete(childId);
  if (state.phase === "awaiting_children" && liveChildIds.size === 0) {
    return {
      _tag: "continue",
      state: { ...state, phase: "awaiting_resumed_parent", liveChildIds },
    };
  }
  return { _tag: "continue", state: { ...state, liveChildIds } };
}

export function noteOmpAgentEnd(
  state: OmpSettlementState,
  isTerminal: boolean,
): OmpSettlementDecision {
  if (!isTerminal || state.phase === "settled" || state.phase === "idle") {
    return { _tag: "continue", state };
  }
  if (state.liveChildIds.size > 0) {
    return {
      _tag: "continue",
      state: { ...state, phase: "awaiting_children", sawAgent: true },
    };
  }
  if (state.phase === "awaiting_children") {
    return { _tag: "continue", state };
  }
  return {
    _tag: "settle",
    status: "completed",
    state: { ...state, phase: "settled", liveChildIds: new Set() },
  };
}

export function noteOmpPromptResultNoAgent(state: OmpSettlementState): OmpSettlementDecision {
  if (state.sawAgent || state.liveChildIds.size > 0 || state.phase === "settled") {
    return { _tag: "continue", state };
  }
  return {
    _tag: "settle",
    status: "completed",
    state: { ...state, phase: "settled" },
  };
}

export function interruptOmpSettlement(state: OmpSettlementState): OmpSettlementDecision {
  return {
    _tag: "settle",
    status: "interrupted",
    state: { phase: "settled", sawAgent: state.sawAgent, liveChildIds: new Set() },
  };
}
