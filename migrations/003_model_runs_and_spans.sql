ALTER TABLE runs
  DROP CONSTRAINT runs_task_check,
  DROP CONSTRAINT runs_provider_check,
  ALTER COLUMN fixture_url DROP NOT NULL,
  ADD COLUMN model_fingerprint text,
  ADD CONSTRAINT runs_task_selection_check CHECK (
    (task = 'fake-effect-v1' AND provider = 'fake' AND fixture_url IS NOT NULL AND model_fingerprint IS NULL)
    OR (task IN ('model-text-v1', 'model-text-length-v1') AND provider IN ('openai-compatible', 'ollama')
      AND fixture_url IS NULL AND model_fingerprint IS NOT NULL AND model_fingerprint ~ '^[a-f0-9]{64}$'
      AND next_attempt_at IS NULL)
  ),
  DROP CONSTRAINT runs_reason_check,
  ADD CONSTRAINT runs_reason_check CHECK (reason IN ('effect_outcome_unknown', 'attempts_exhausted', 'deadline_exceeded', 'tool_denied')),
  DROP CONSTRAINT runs_uncertain_failure_check,
  ADD CONSTRAINT runs_uncertain_failure_check CHECK (
    effect_state <> 'potentially_dispatched' OR state <> 'failed' OR reason = 'effect_outcome_unknown'
      OR (reason = 'tool_denied' AND task IN ('model-text-v1', 'model-text-length-v1'))
  );

CREATE TABLE run_spans (
  run_id uuid NOT NULL,
  generation integer NOT NULL,
  version integer NOT NULL DEFAULT 1 CHECK (version = 1),
  step text NOT NULL CHECK (step IN ('provider', 'text_length', 'tool_policy', 'fixture_post', 'fixture_get')),
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  latency_ms bigint CHECK (latency_ms BETWEEN 0 AND 9007199254740991),
  outcome text CHECK (outcome IN ('succeeded', 'unknown', 'denied', 'interrupted', 'transient', 'invalid')),
  input_tokens bigint CHECK (input_tokens BETWEEN 0 AND 9007199254740991),
  output_tokens bigint CHECK (output_tokens BETWEEN 0 AND 9007199254740991),
  total_tokens bigint CHECK (total_tokens BETWEEN 0 AND 9007199254740991),
  PRIMARY KEY (run_id, generation, step),
  FOREIGN KEY (run_id, generation) REFERENCES attempts(run_id, generation),
  CHECK ((latency_ms IS NULL) = (outcome IS NULL)),
  CHECK (step = 'provider' OR (input_tokens IS NULL AND output_tokens IS NULL AND total_tokens IS NULL))
);
