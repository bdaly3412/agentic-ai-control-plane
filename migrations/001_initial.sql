CREATE TABLE runs (
  id uuid PRIMARY KEY,
  task text NOT NULL CHECK (task = 'fake-effect-v1'),
  provider text NOT NULL CHECK (provider = 'fake'),
  fixture_url text NOT NULL,
  payload jsonb NOT NULL,
  effect_key text NOT NULL UNIQUE,
  effect_state text NOT NULL DEFAULT 'intent' CHECK (effect_state IN ('intent', 'potentially_dispatched', 'checkpointed')),
  result jsonb,
  state text NOT NULL DEFAULT 'queued' CHECK (state IN ('queued', 'running', 'succeeded', 'dead_letter', 'cancelled')),
  reason text CHECK (reason IN ('effect_outcome_unknown', 'attempts_exhausted', 'deadline_exceeded')),
  generation integer NOT NULL DEFAULT 0 CHECK (generation BETWEEN 0 AND max_attempts),
  max_attempts integer NOT NULL CHECK (max_attempts > 0),
  lease_until timestamptz,
  deadline_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  CHECK ((state = 'running') = (lease_until IS NOT NULL)),
  CHECK ((state = 'dead_letter') = (reason IS NOT NULL)),
  CHECK ((effect_state = 'checkpointed') = (result IS NOT NULL)),
  CHECK (state <> 'succeeded' OR effect_state = 'checkpointed'),
  CHECK (state NOT IN ('queued', 'cancelled') OR effect_state = 'intent'),
  CHECK (effect_state <> 'potentially_dispatched' OR state <> 'dead_letter' OR reason = 'effect_outcome_unknown'),
  CHECK (lease_until IS NULL OR lease_until <= deadline_at)
);

CREATE INDEX runs_claim_idx ON runs (created_at, id) WHERE state IN ('queued', 'running');

CREATE TABLE attempts (
  run_id uuid NOT NULL REFERENCES runs(id),
  generation integer NOT NULL CHECK (generation > 0),
  started_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  finished_at timestamptz,
  outcome text CHECK (outcome IN ('lease_expired', 'succeeded', 'dead_letter', 'cancelled', 'deferred')),
  PRIMARY KEY (run_id, generation),
  CHECK ((finished_at IS NULL) = (outcome IS NULL))
);

CREATE UNIQUE INDEX attempts_open_idx ON attempts (run_id) WHERE outcome IS NULL;
