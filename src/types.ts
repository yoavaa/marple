// SessionRecord v1. See DL#02 "Record (schema v1)".

export type Category = "A" | "B" | "C" | "D" | "E" | "F" | "G" | "H" | "I" | "J" | "K" | "L";

export type FrictionKind =
  | "slow_cmd"
  | "error"
  | "rerun"
  | "wide_search"
  | "cold_start"
  | "ci_wait"
  | "compaction"
  | "interrupt"
  | "correction"
  | "ask_user"
  | "contention"
  | "auth";

export type BashClass = "test" | "build" | "install" | "ci" | "explore" | "other";

export interface FrictionEvent {
  kind: FrictionKind;
  sig: string;
  cat: Category;
  n: number;
  s: number;
}

export interface Correction {
  summary: string;
  cat: Category;
  at: string | null;
}

export interface Summary {
  text: string;
  model: string;
  tokens: { input: number; output: number };
  at: string;
}

export interface InterviewBlocker {
  summary: string;
  cat: Category;
  minutes_lost: number;
  evidence: string;
}

export interface AccessIssue {
  tool: string;
  kind: "missing_login" | "expired" | "missing_credential" | "missing_permission" | "network_or_vpn";
  resolved_by: "agent" | "user" | "unresolved";
  minutes_lost: number;
  summary: string;
}

export interface Interview {
  outcome: "shipped" | "partial" | "abandoned" | "exploration";
  blockers: InterviewBlocker[];
  one_fix: string;
  missing_knowledge: string;
  repeated_rules: string[];
  access_issues: AccessIssue[];
  model: string;
  tokens: { input: number; output: number };
  at: string;
}

export interface SessionContext {
  cwd: string | null;
  repo: string | null;
  project: string;
  branch: string | null;
  host: string;
  env: string;
  claude_version: string | null;
}

export interface SessionRecord {
  schema: 1;
  session_id: string;
  transcript_path: string;
  extracted_at: string;
  transcript_mtime: number;
  extractor_version: number;
  source: "hook" | "backfill";
  synced_from: string | null;
  end_reasons: string[];
  context: SessionContext;
  entrypoint: string | null;
  is_interactive: boolean;
  summary: Summary | null;
  corrections: Correction[];
  interview: Interview | null;
  time: {
    start: string | null;
    end: string | null;
    wall_s: number;
    active_s: number;
    agent_s: number;
    model_step_median_s: number;
  };
  tokens: {
    input: { fresh: number; cache_read: number; cache_write: number };
    output: number;
    by_model: Record<string, { input: number; output: number }>;
  };
  context_tokens: { median: number; p90: number };
  interaction: { human_prompts: number; interrupts: number; ask_user: number; compactions: number };
  tools: {
    calls: number;
    errors: number;
    error_s: number;
    bash_s: Record<BashClass, number>;
    by_name: Record<string, number>;
    outliers_over_900s: number;
    slowest: { class: BashClass; s: number; sig: string }[];
  };
  output: { prs: { repo: string; number: number }[]; files_edited: number; subagents: number };
  friction: FrictionEvent[];
  commands: Record<string, number>; // normalized segment signature → runs (main thread, non-explore, non-ci)
  unknown_types: Record<string, number>;
  bad_lines: number;
}

export interface MarpleConfig {
  classify?: Partial<Record<BashClass, string[]>>;
  summary?: { enabled?: boolean; model?: string };
  interview?: { model?: string };
  remotes?: { name: string; exec: string }[];
}
