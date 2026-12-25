export type LayaSettings = {
  /** Who is asked when the built-in judgment is split; `rules`, the default, asks nobody. */
  mode?: 'cloud' | 'local' | 'jev' | 'rules';
  shareTraining?: boolean;
  /** Legacy local worker preference; mode now selects the judgment provider. */
  enabled?: boolean;
  recordTraining?: boolean;
  pythonPath?: string;
  checkpointPath?: string;
};

/** Messages PugPort never sees to answer them are shared only when the user switched that on themselves. */
export function layaSharesTraining(settings: LayaSettings | undefined, region?: 'eu' | 'other'): boolean {
  const mode = settings?.mode ?? 'rules';
  return mode === 'cloud'
    ? (settings?.shareTraining ?? region === 'other')
    : mode === 'rules' && settings?.shareTraining === true;
}

export type LayaState = {
  message: string;
  recent_context: string;
  reference_text: string;
  attachments: Array<{ kind: string; name: string; mime_type?: string }>;
  candidate_executors: string[];
};

export type LayaModelVersion = 'pugport-laya-v4' | 'pugport-laya-v6';

export type LayaOrchestration = 'direct' | 'single_agent' | 'swarm';

export type LayaScheduleIntent = 'none' | 'once' | 'recurring';

export type LayaChoices = {
  task_type:
    | 'conversation'
    | 'coding'
    | 'research'
    | 'writing'
    | 'translation'
    | 'data_analysis'
    | 'media'
    | 'automation'
    | 'mixed'
    | 'unclear';
  difficulty: 'simple' | 'standard' | 'complex' | 'unclear';
  web_search: 'yes' | 'no' | 'unclear';
  input_modality: 'text' | 'image' | 'audio' | 'video' | 'mixed' | 'unclear';
  document_read: 'yes' | 'no' | 'unclear';
  media_output:
    | 'none'
    | 'image_create'
    | 'image_edit'
    | 'speech'
    | 'music'
    | 'video_generate'
    | 'video_render'
    | 'mixed'
    | 'unclear';
  project_access: 'none' | 'read' | 'write' | 'unclear';
  run_commands: 'yes' | 'no' | 'unclear';
  browser_use: 'yes' | 'no' | 'unclear';
  executor_intent: 'none' | 'assign' | 'exclude' | 'reassign' | 'mention_only' | 'unclear';
  /** Optional v6 advisory head; missing values default safely and never auto-enable Pack mode. */
  orchestration?: LayaOrchestration;
  /** Optional v6 advisory head; missing values default safely and never auto-create routines. */
  schedule_intent?: LayaScheduleIntent;
};

export type LayaInference = {
  status: 'ok' | 'fallback' | 'skipped';
  reason: string;
  modelVersion: LayaModelVersion;
  modelSha256?: string;
  device?: string;
  latencyMs: number;
  choices?: LayaChoices;
  raw?: Record<string, unknown>;
};

export type LayaStatus = {
  state: 'disabled' | 'starting' | 'ready' | 'error';
  modelVersion: LayaModelVersion;
  device?: string;
  reason?: string;
  lastLatencyMs?: number;
  region?: 'eu' | 'other';
};

export type LayaPolicy = {
  applied: boolean;
  reasons: string[];
  conflicts: string[];
  runtimeId?: string;
  /** The message names a service with several accounts, not one of them. */
  provider?: import('./types.ts').Provider;
  /** The model the message names, as "opus 5.6". */
  model?: string;
  excludeRuntimeIds: string[];
  permissionMode?: 'read-only';
  prohibitCommands?: boolean;
  suggestedTier?: 'light' | 'standard' | 'strong';
  /** `xhigh` only after the strongest tier did not do it. */
  suggestedEffort?: 'low' | 'medium' | 'high' | 'xhigh';
  /** Where the tier came from: the built-in judgment with its reasons, or the model asked when that was split. */
  tierBasis?: string;
  /** The same as codes, for the interface. */
  why?: import('./types.ts').RouteWhy;
  /** Optional v6 advisory topology suggestion; never auto-enables Pack or widens permissions. */
  suggestedOrchestration?: LayaOrchestration;
  /** Optional v6 advisory schedule intent; never auto-creates a bot or routine. */
  suggestedScheduleIntent?: LayaScheduleIntent;
  /** Classification saw a compacted input; start cautiously and assess without blocking the reply. */
  needsAssessment?: boolean;
  category?: { id: string; confidence: 'high' | 'low'; reason: string };
};

export type LayaRouteAssessment = {
  status: 'running' | 'completed' | 'skipped' | 'failed';
  runId?: string;
  suggestedTier?: 'light' | 'standard' | 'strong';
  suggestedEffort?: 'low' | 'medium' | 'high';
  reason: string;
  /** When the assessment ended; a later step may follow its advice only after this. */
  completedAt?: string;
};

export type LayaReviewRecord = {
  id: string;
  workflowId: string;
  messageId?: string;
  origin?: 'user' | 'steering';
  projectId: string;
  conversationId: string;
  createdAt: string;
  question: string;
  state: LayaState;
  inference: LayaInference;
  policy: LayaPolicy;
  outcome?: {
    status: string;
    assessment?: LayaRouteAssessment;
    routes: Array<{
      runId: string;
      runtimeId?: string;
      model?: string;
      effort?: string;
      reason?: string;
      stepId?: string;
      startedAt?: string;
      /** The tier routing aimed at for this step. */
      targetTier?: 'light' | 'standard' | 'strong';
    }>;
  };
  training: {
    status: 'pending' | 'reviewed' | 'reserved' | 'used' | 'excluded';
    batchId?: string;
    modelVersion?: string;
    updatedAt: string;
  };
};
