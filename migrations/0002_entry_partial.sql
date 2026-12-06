-- Only for databases created before is_partial existed. A database built
-- from 0001_init.sql already has the column and will reject this file.
ALTER TABLE entries ADD COLUMN is_partial INTEGER NOT NULL DEFAULT 0;
