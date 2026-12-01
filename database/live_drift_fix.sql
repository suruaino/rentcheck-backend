USE rentcheck_db;

-- ============================================================
-- live_drift_fix.sql — bring the LIVE database back in line with
-- database/schema.sql (and the application code).
--
-- WHY THIS FILE EXISTS
--   schema.sql uses CREATE TABLE IF NOT EXISTS. When a table already
--   exists, MySQL raises warning 1050 and skips the statement ENTIRELY
--   - it never compares columns, types, enums, defaults or indexes
--   against what you passed. Running schema.sql on an existing database
--   therefore reports exit 0 while changing nothing, and the file and
--   the live schema drifted apart silently over time.
--
--   This script contains ONLY the fixes where schema.sql (and the code)
--   are AHEAD of live - i.e. where live is missing or mis-typed
--   something. An information_schema diff (file vs live) found the list
--   below on 2026-12-01.
--
-- IDEMPOTENT: every statement is guarded, exactly like the
-- rc_schema_patch procedure at the end of schema.sql. Safe to re-run.
--
-- RUN: mysql -u root -p < database/live_drift_fix.sql
-- ============================================================

DROP PROCEDURE IF EXISTS rc_drift_fix;
DELIMITER $$

CREATE PROCEDURE rc_drift_fix()
BEGIN
  -- --------------------------------------------------------
  -- 1. audit_logs: add the three columns the code writes.
  --    authController INSERTs
  --      (user_id, action, entity_type, entity_id, metadata)
  --    on every login/registration, but live only has
  --    id, user_id, action, description, created_at.
  --    Symptom today: "Audit log write failed: Unknown column
  --    'entity_type' in 'field list'" printed on every login.
  --    Live's extra `description` column is left untouched (data).
  -- --------------------------------------------------------
  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'audit_logs' AND COLUMN_NAME = 'entity_type'
  ) THEN
    ALTER TABLE audit_logs ADD COLUMN entity_type VARCHAR(100) NULL AFTER action;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'audit_logs' AND COLUMN_NAME = 'entity_id'
  ) THEN
    ALTER TABLE audit_logs ADD COLUMN entity_id VARCHAR(100) NULL AFTER entity_type;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'audit_logs' AND COLUMN_NAME = 'metadata'
  ) THEN
    ALTER TABLE audit_logs ADD COLUMN metadata JSON NULL AFTER entity_id;
  END IF;

  -- --------------------------------------------------------
  -- 2. tenancies.payment_frequency: standardise on 'semi_annually'.
  --    Three sources already use that spelling: schema.sql, the API
  --    validator (tenancyController: 'monthly, quarterly,
  --    semi_annually, annually') and the tenant_invitations table.
  --    Live tenancies had only 'biannually' - the SAME real-world
  --    option (every 6 months) under a different word. MySQL enums are
  --    literal, so accepting 'semi_annually' in the API and inserting
  --    it into an enum without that member fails with error 1265
  --    (Data truncated) -> HTTP 500 for any landlord choosing
  --    "pay every 6 months".
  --    DEFAULT kept as live's current 'monthly' (see decision D4).
  -- --------------------------------------------------------
  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tenancies'
      AND COLUMN_NAME = 'payment_frequency' AND COLUMN_TYPE LIKE '%semi_annually%'
  ) THEN
    UPDATE tenancies SET payment_frequency = 'semi_annually' WHERE payment_frequency = 'biannually';
    ALTER TABLE tenancies
      MODIFY COLUMN payment_frequency ENUM('monthly', 'quarterly', 'semi_annually', 'annually')
      NOT NULL DEFAULT 'monthly';
  END IF;

  -- --------------------------------------------------------
  -- 3. updated_at columns that schema.sql defines but live lacks.
  --    No application code writes them YET - this is preventive:
  --    the first UPDATE ... SET updated_at on these tables would fail.
  -- --------------------------------------------------------
  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tenancies' AND COLUMN_NAME = 'updated_at'
  ) THEN
    ALTER TABLE tenancies
      ADD COLUMN updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      AFTER created_at;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invitations' AND COLUMN_NAME = 'updated_at'
  ) THEN
    ALTER TABLE invitations
      ADD COLUMN updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      AFTER created_at;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'property_caretakers' AND COLUMN_NAME = 'updated_at'
  ) THEN
    ALTER TABLE property_caretakers
      ADD COLUMN updated_at TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
      AFTER created_at;
  END IF;

  -- --------------------------------------------------------
  -- 4. tenancies.agreement_ref UNIQUE index.
  --    schema.sql declares the column UNIQUE; live had no index at
  --    all, so duplicate agreement references were possible.
  --    PRE-CHECKED 2026-12-01: 0 duplicate values exist, so the
  --    index build cannot fail. (If you run this on a database that
  --    may have duplicates, check first:
  --      SELECT agreement_ref, COUNT(*) c FROM tenancies
  --      GROUP BY agreement_ref HAVING c > 1;)
  -- --------------------------------------------------------
  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tenancies' AND COLUMN_NAME = 'agreement_ref'
  ) THEN
    ALTER TABLE tenancies ADD UNIQUE INDEX uq_tenancies_agreement_ref (agreement_ref);
  END IF;

  -- --------------------------------------------------------
  -- 5. users.account_status: add 'inactive' (was D2).
  --    schema.sql allows ('active','suspended','inactive'); live only
  --    had the first two. No code currently SETs 'inactive' on users,
  --    so widening the enum changes nothing today and simply makes
  --    live match the file. (Never shrink live - data safety first.)
  -- --------------------------------------------------------
  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users'
      AND COLUMN_NAME = 'account_status' AND COLUMN_TYPE LIKE '%inactive%'
  ) THEN
    ALTER TABLE users
      MODIFY COLUMN account_status ENUM('active', 'suspended', 'inactive') NOT NULL DEFAULT 'active';
  END IF;

  -- --------------------------------------------------------
  -- 6. users.phone: VARCHAR(20) -> VARCHAR(50) (was D3).
  --    schema.sql says 50; live said 20. Widening is always safe
  --    (existing values and the unique index are preserved).
  -- --------------------------------------------------------
  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users'
      AND COLUMN_NAME = 'phone' AND COLUMN_TYPE LIKE 'varchar(50)%'
  ) THEN
    ALTER TABLE users MODIFY COLUMN phone VARCHAR(50) NULL;
  END IF;

  -- --------------------------------------------------------
  -- 7. tenancies.payment_frequency DEFAULT 'monthly' -> 'annually'
  --    (was D4). Three sources say 'annually': schema.sql,
  --    tenant_invitations' default, and the invitation API fallback
  --    (invitationController:451). Only the live column said 'monthly'.
  --    BEHAVIOUR CHANGE: inserts that omit payment_frequency now get
  --    'annually' instead of 'monthly' - notably the register-via-
  --    invitation path (authController:474), which does not set it.
  --    (Enum members here repeat fix #2 so this statement is also
  --    correct on a database that never ran #2.)
  -- --------------------------------------------------------
  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tenancies'
      AND COLUMN_NAME = 'payment_frequency' AND COLUMN_DEFAULT = 'annually'
  ) THEN
    ALTER TABLE tenancies
      MODIFY COLUMN payment_frequency ENUM('monthly', 'quarterly', 'semi_annually', 'annually')
      NOT NULL DEFAULT 'annually';
  END IF;
END$$

DELIMITER ;

CALL rc_drift_fix();
DROP PROCEDURE IF EXISTS rc_drift_fix;

-- ============================================================
-- RESOLUTIONS (all five decided & applied 2026-12-01)
-- The earlier D1-D5 open questions were resolved as follows:
--
--   D1. users.role - LIVE WINS: schema.sql's enum was widened to the
--       6 values live already had (adds property_manager, artisan)
--       for the RBAC work. Never shrink live - rows may use them.
--   D2. users.account_status - FILE WINS: 'inactive' added to live
--       (statement 5). No code sets it today; harmless alignment.
--   D3. users.phone - FILE WINS: widened live to VARCHAR(50)
--       (statement 6). Widening is always safe.
--   D4. payment_frequency DEFAULT - FILE + API WIN: now 'annually'
--       (statement 7). See the behaviour-change note there.
--   D5. audit_logs.description - LIVE WINS: the column is kept and
--       added to schema.sql (below). No code writes it; dropping it
--       would risk data for no gain.
--
-- schema.sql and the live database now agree on all of the above.
-- This script remains idempotent: re-running it changes nothing.
-- ============================================================
