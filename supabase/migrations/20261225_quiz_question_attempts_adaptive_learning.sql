-- ==============================================================================
-- LAMLA Guide AI — Non-Destructive Adaptive Learning Migration (v2.5.0)
-- Adds per-question topic attempt tracking WITHOUT altering existing quiz_attempts.
-- Safe to run multiple times (idempotent).
-- ==============================================================================

CREATE TABLE IF NOT EXISTS public.quiz_question_attempts (
  id uuid DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id uuid NOT NULL REFERENCES auth.users(id) ON DELETE CASCADE,
  session_id uuid NOT NULL,
  quiz_id text,
  question_index integer NOT NULL DEFAULT 0,
  topic_label text NOT NULL,
  question_stem text,
  selected_answer text,
  correct_answer text,
  is_correct boolean NOT NULL DEFAULT false,
  difficulty text DEFAULT 'intermediate',
  attempted_at timestamptz DEFAULT now()
);

ALTER TABLE public.quiz_question_attempts ENABLE ROW LEVEL SECURITY;

DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_policies
    WHERE schemaname = 'public'
      AND tablename = 'quiz_question_attempts'
      AND policyname = 'Users manage own quiz question attempts'
  ) THEN
    CREATE POLICY "Users manage own quiz question attempts"
      ON public.quiz_question_attempts
      FOR ALL
      USING (auth.uid() = user_id)
      WITH CHECK (auth.uid() = user_id);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_qqa_user_session
  ON public.quiz_question_attempts (user_id, session_id);

CREATE INDEX IF NOT EXISTS idx_qqa_user_topic
  ON public.quiz_question_attempts (user_id, topic_label);
