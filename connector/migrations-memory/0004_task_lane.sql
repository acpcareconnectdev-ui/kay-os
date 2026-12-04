-- Where a task sits in the owner's attention: 'now' (being worked on), 'next' (planned), or 'later'
-- (parked). Set when a task is created and changed by task_moved. Derived from the log like the rest
-- of this table, so a rebuild fills it in; the default covers rows made before the column existed.
ALTER TABLE tasks ADD COLUMN lane TEXT NOT NULL DEFAULT 'next';
