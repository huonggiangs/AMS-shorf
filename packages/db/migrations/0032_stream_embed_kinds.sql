-- 0032: creative_stream nhan them loai 'youtube' va 'gdrive' (tham chieu, KHONG luu video tren he thong).
-- Rang buoc CHECK khong sua truc tiep duoc tren SQLite/D1 => dung lai bang (tao moi, chep, xoa, doi ten). Du lieu cu giu nguyen.
CREATE TABLE creative_stream_new (
  creative_id TEXT NOT NULL PRIMARY KEY,
  delivery TEXT NOT NULL DEFAULT 'stream' CHECK (delivery IN ('stream')),
  stream_url TEXT NOT NULL,
  stream_kind TEXT NOT NULL CHECK (stream_kind IN ('mp4','webm','hls','dash','youtube','gdrive')),
  declared_duration_s INTEGER NOT NULL,
  content_type TEXT,
  content_length BIGINT,
  etag TEXT,
  last_modified TEXT,
  body_hash TEXT,
  binding TEXT NOT NULL,
  probe_status TEXT NOT NULL DEFAULT 'ok' CHECK (probe_status IN ('ok','changed','unreachable','http_error')),
  probe_detail TEXT,
  fail_count INTEGER NOT NULL DEFAULT 0,
  needs_review INTEGER NOT NULL DEFAULT 0 CHECK (needs_review IN (0,1)),
  checked_at TEXT NOT NULL,
  full_view_by TEXT,
  full_view_at TEXT,
  approved_binding TEXT,
  approved_at TEXT,
  created_at TEXT NOT NULL
);
INSERT INTO creative_stream_new SELECT creative_id, delivery, stream_url, stream_kind, declared_duration_s, content_type, content_length, etag, last_modified, body_hash, binding, probe_status, probe_detail, fail_count, needs_review, checked_at, full_view_by, full_view_at, approved_binding, approved_at, created_at FROM creative_stream;
DROP TABLE creative_stream;
ALTER TABLE creative_stream_new RENAME TO creative_stream;
CREATE INDEX IF NOT EXISTS idx_creative_stream_check ON creative_stream(checked_at);
CREATE INDEX IF NOT EXISTS idx_creative_stream_status ON creative_stream(probe_status, needs_review);
