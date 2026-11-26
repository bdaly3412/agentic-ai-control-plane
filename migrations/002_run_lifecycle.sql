ALTER TABLE runs
  DROP CONSTRAINT runs_state_check,
  DROP CONSTRAINT runs_check2,
  DROP CONSTRAINT runs_check5,
  DROP CONSTRAINT runs_check6,
  ADD COLUMN disposition text CONSTRAINT runs_disposition_check CHECK (
    disposition IS NULL OR (disposition = 'dead_letter' AND state = 'failed')
  ),
  ADD COLUMN next_attempt_at timestamptz;

UPDATE runs SET state = 'failed', disposition = 'dead_letter' WHERE state = 'dead_letter';

ALTER TABLE runs
  ADD CONSTRAINT runs_state_check CHECK (state IN ('queued', 'running', 'succeeded', 'failed', 'cancelled')),
  ADD CONSTRAINT runs_failure_reason_check CHECK ((state = 'failed') = (reason IS NOT NULL)),
  ADD CONSTRAINT runs_cancelled_intent_check CHECK (state <> 'cancelled' OR effect_state = 'intent'),
  ADD CONSTRAINT runs_queued_effect_check CHECK (state <> 'queued' OR effect_state <> 'checkpointed'),
  ADD CONSTRAINT runs_receipt_schedule_check CHECK (
    (next_attempt_at IS NOT NULL) = (state = 'queued' AND effect_state = 'potentially_dispatched')
    AND (next_attempt_at IS NULL OR (generation > 0 AND generation < max_attempts AND next_attempt_at <= deadline_at))
  ),
  ADD CONSTRAINT runs_uncertain_failure_check CHECK (
    effect_state <> 'potentially_dispatched' OR state <> 'failed' OR reason = 'effect_outcome_unknown'
  );

ALTER TABLE attempts DROP CONSTRAINT attempts_outcome_check,
  ADD CONSTRAINT attempts_outcome_check CHECK (
    outcome IN ('lease_expired', 'succeeded', 'dead_letter', 'cancelled', 'deferred', 'receipt_retry')
  );
