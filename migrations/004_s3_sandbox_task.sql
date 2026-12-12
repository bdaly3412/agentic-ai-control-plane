-- v0.2 pilot: one narrow S3 object task. fixture_url holds the loopback bucket URL for this task.
ALTER TABLE runs
  DROP CONSTRAINT runs_task_selection_check,
  ADD CONSTRAINT runs_task_selection_check CHECK (
    (task = 'fake-effect-v1' AND provider = 'fake' AND fixture_url IS NOT NULL AND model_fingerprint IS NULL)
    OR (task = 's3-object-v1' AND provider = 's3-sandbox' AND fixture_url IS NOT NULL AND model_fingerprint IS NULL)
    OR (task IN ('model-text-v1', 'model-text-length-v1') AND provider IN ('openai-compatible', 'ollama')
      AND fixture_url IS NULL AND model_fingerprint IS NOT NULL AND model_fingerprint ~ '^[a-f0-9]{64}$'
      AND next_attempt_at IS NULL)
  );
