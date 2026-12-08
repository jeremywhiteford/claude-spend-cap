CREATE TABLE IF NOT EXISTS ai_usage (
  id integer PRIMARY KEY NOT NULL,
  month text NOT NULL,
  feature text NOT NULL,
  user_id text,
  model text NOT NULL,
  state text NOT NULL,
  reserved_micros numeric NOT NULL,
  cost_micros numeric NOT NULL,
  input_tokens numeric NOT NULL,
  output_tokens numeric NOT NULL,
  updated_at text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL,
  created_at text DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')) NOT NULL
);
CREATE INDEX IF NOT EXISTS ai_usage_month_idx ON ai_usage (month);
