-- ============================================================
-- database/schema.sql - SINGLE SOURCE OF TRUTH for the rentcheck
-- schema (Stages 1-5). One import provisions a brand-new database;
-- section 13 then patches older databases in place, so this file is
-- the only schema artifact to apply or review.
-- ============================================================
CREATE DATABASE IF NOT EXISTS rentcheck_db
  CHARACTER SET utf8mb4
  COLLATE utf8mb4_unicode_ci;

USE rentcheck_db;

-- 1. Users
CREATE TABLE IF NOT EXISTS users (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  first_name VARCHAR(100) NOT NULL,
  last_name VARCHAR(100) NOT NULL DEFAULT '',
  email VARCHAR(255) NULL UNIQUE,
  phone VARCHAR(50) NULL UNIQUE,
  password_hash VARCHAR(255) NOT NULL,
  role ENUM('landlord', 'property_manager', 'tenant', 'caretaker', 'artisan', 'admin') NOT NULL DEFAULT 'landlord',
  estate_title VARCHAR(255) NULL,
  title VARCHAR(100) NULL,
  account_status ENUM('active', 'suspended', 'inactive') NOT NULL DEFAULT 'active',
  email_verified_at DATETIME NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
);

-- 2. Properties
CREATE TABLE IF NOT EXISTS properties (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  landlord_id BIGINT UNSIGNED NULL,
  -- Legacy write target: propertyController INSERTs (owner_id, landlord_id)
  -- with the same user id in both, so this column must exist on fresh
  -- imports too. Section 13 backfills it on databases built from older files.
  owner_id BIGINT UNSIGNED NULL,
  name VARCHAR(255) NOT NULL,
  property_type VARCHAR(100) NULL,
  total_units INT UNSIGNED NOT NULL DEFAULT 0,
  rent_per_unit DECIMAL(15, 2) NOT NULL DEFAULT 0.00,
  description TEXT NULL,
  address VARCHAR(255) NOT NULL,
  city VARCHAR(100) NOT NULL,
  state VARCHAR(100) NOT NULL,
  country VARCHAR(100) NOT NULL DEFAULT 'Nigeria',
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_properties_owner (owner_id),
  CONSTRAINT fk_properties_landlord FOREIGN KEY (landlord_id) REFERENCES users(id) ON DELETE CASCADE
);

-- 3. Units
CREATE TABLE IF NOT EXISTS units (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  property_id BIGINT UNSIGNED NOT NULL,
  unit_number VARCHAR(100) NOT NULL,
  unit_type VARCHAR(100) NULL,
  rent_amount DECIMAL(15, 2) NOT NULL DEFAULT 0.00,
  bedrooms INT UNSIGNED NOT NULL DEFAULT 0,
  bathrooms DECIMAL(4, 1) NOT NULL DEFAULT 0.0,
  occupancy_status ENUM('vacant', 'occupied') NOT NULL DEFAULT 'vacant',
  status ENUM('active', 'inactive') NOT NULL DEFAULT 'active',
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_property_unit_number (property_id, unit_number),
  CONSTRAINT fk_units_property FOREIGN KEY (property_id) REFERENCES properties(id) ON DELETE CASCADE
);

-- 4. Property Caretakers
CREATE TABLE IF NOT EXISTS property_caretakers (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  property_id BIGINT UNSIGNED NOT NULL,
  caretaker_id BIGINT UNSIGNED NOT NULL,
  assigned_by BIGINT UNSIGNED NULL,
  status ENUM('pending', 'active', 'revoked') NOT NULL DEFAULT 'active',
  can_manage_maintenance TINYINT(1) NOT NULL DEFAULT 0,
  can_record_cash_payments TINYINT(1) NOT NULL DEFAULT 0,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  UNIQUE KEY uq_property_caretaker (property_id, caretaker_id),
  CONSTRAINT fk_pc_property FOREIGN KEY (property_id) REFERENCES properties(id) ON DELETE CASCADE,
  CONSTRAINT fk_pc_caretaker FOREIGN KEY (caretaker_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_pc_assigned_by FOREIGN KEY (assigned_by) REFERENCES users(id) ON DELETE SET NULL
);

-- 5. Invitations (Stage 2 property/caretaker/tenant invites)
CREATE TABLE IF NOT EXISTS invitations (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  property_id BIGINT UNSIGNED NOT NULL,
  unit_id BIGINT UNSIGNED NULL,
  invited_by BIGINT UNSIGNED NOT NULL,
  invitee_email VARCHAR(255) NULL,
  invitee_phone VARCHAR(50) NULL,
  role ENUM('tenant', 'caretaker') NOT NULL,
  agreed_rent DECIMAL(15, 2) NULL,
  caution_deposit DECIMAL(15, 2) NULL,
  can_manage_maintenance TINYINT(1) NOT NULL DEFAULT 0,
  can_record_cash_payments TINYINT(1) NOT NULL DEFAULT 0,
  token VARCHAR(255) NOT NULL UNIQUE,
  status ENUM('pending', 'accepted', 'expired', 'revoked') NOT NULL DEFAULT 'pending',
  expires_at DATETIME NOT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_inv_property FOREIGN KEY (property_id) REFERENCES properties(id) ON DELETE CASCADE,
  CONSTRAINT fk_inv_unit FOREIGN KEY (unit_id) REFERENCES units(id) ON DELETE SET NULL,
  CONSTRAINT fk_inv_invited_by FOREIGN KEY (invited_by) REFERENCES users(id) ON DELETE CASCADE
);

-- 6. Tenant Invitations (Stage 3 invite-code onboarding)
CREATE TABLE IF NOT EXISTS tenant_invitations (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  invite_code VARCHAR(64) NOT NULL UNIQUE,
  property_id BIGINT UNSIGNED NOT NULL,
  unit_id BIGINT UNSIGNED NOT NULL,
  invited_by BIGINT UNSIGNED NOT NULL,
  tenant_id BIGINT UNSIGNED NULL,
  full_name VARCHAR(255) NOT NULL,
  email VARCHAR(255) NULL,
  phone VARCHAR(50) NULL,
  agreed_rent DECIMAL(15, 2) NOT NULL DEFAULT 0.00,
  service_charge DECIMAL(15, 2) NOT NULL DEFAULT 0.00,
  caution_deposit DECIMAL(15, 2) NOT NULL DEFAULT 0.00,
  payment_frequency ENUM('monthly', 'quarterly', 'semi_annually', 'annually') NOT NULL DEFAULT 'annually',
  start_date DATE NOT NULL,
  end_date DATE NOT NULL,
  status ENUM('pending', 'accepted', 'expired', 'revoked') NOT NULL DEFAULT 'pending',
  expires_at DATETIME NOT NULL,
  accepted_at DATETIME NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_ti_code (invite_code),
  INDEX idx_ti_property_unit (property_id, unit_id),
  CONSTRAINT fk_ti_property FOREIGN KEY (property_id) REFERENCES properties(id) ON DELETE CASCADE,
  CONSTRAINT fk_ti_unit FOREIGN KEY (unit_id) REFERENCES units(id) ON DELETE CASCADE,
  CONSTRAINT fk_ti_invited_by FOREIGN KEY (invited_by) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_ti_tenant FOREIGN KEY (tenant_id) REFERENCES users(id) ON DELETE SET NULL
);

-- 7. Tenancies (Stage 3 leases & agreements)
CREATE TABLE IF NOT EXISTS tenancies (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  agreement_ref VARCHAR(100) NOT NULL UNIQUE,
  tenant_id BIGINT UNSIGNED NOT NULL,
  property_id BIGINT UNSIGNED NOT NULL,
  unit_id BIGINT UNSIGNED NOT NULL,
  rent_amount DECIMAL(15, 2) NOT NULL DEFAULT 0.00,
  service_charge DECIMAL(15, 2) NOT NULL DEFAULT 0.00,
  caution_deposit DECIMAL(15, 2) NOT NULL DEFAULT 0.00,
  payment_frequency ENUM('monthly', 'quarterly', 'semi_annually', 'annually') NOT NULL DEFAULT 'annually',
  lease_document_url VARCHAR(500) NULL,
  start_date DATE NOT NULL,
  end_date DATE NULL,
  status ENUM('active', 'ended', 'terminated') NOT NULL DEFAULT 'active',
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_tenancies_tenant (tenant_id),
  INDEX idx_tenancies_property_unit (property_id, unit_id),
  CONSTRAINT fk_tenancy_tenant FOREIGN KEY (tenant_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_tenancy_property FOREIGN KEY (property_id) REFERENCES properties(id) ON DELETE CASCADE,
  CONSTRAINT fk_tenancy_unit FOREIGN KEY (unit_id) REFERENCES units(id) ON DELETE CASCADE
);

-- 8. Rent Schedules (Stage 3 billing schedules)
CREATE TABLE IF NOT EXISTS rent_schedules (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  tenancy_id BIGINT UNSIGNED NOT NULL,
  item_type ENUM('rent', 'service_charge', 'caution_deposit', 'renewal_rent') NOT NULL DEFAULT 'rent',
  billing_cycle VARCHAR(100) NOT NULL,
  due_date DATE NOT NULL,
  total_due DECIMAL(15, 2) NOT NULL DEFAULT 0.00,
  amount_paid DECIMAL(15, 2) NOT NULL DEFAULT 0.00,
  status ENUM('pending', 'partial', 'paid', 'overdue') NOT NULL DEFAULT 'pending',
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_rs_tenancy (tenancy_id),
  INDEX idx_rs_due_date (due_date),
  CONSTRAINT fk_rs_tenancy FOREIGN KEY (tenancy_id) REFERENCES tenancies(id) ON DELETE CASCADE
);

-- 9. Audit Logs
CREATE TABLE IF NOT EXISTS audit_logs (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT UNSIGNED NULL,
  action VARCHAR(100) NOT NULL,
  entity_type VARCHAR(100) NULL,
  entity_id VARCHAR(100) NULL,
  metadata JSON NULL,
  description TEXT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_audit_user (user_id),
  INDEX idx_audit_action (action),
  CONSTRAINT fk_audit_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE SET NULL
);

-- 10. Stage 1 Tables: OTP Codes, Tenant Profiles, User Preferences
CREATE TABLE IF NOT EXISTS otp_codes (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT UNSIGNED NULL,
  identifier VARCHAR(255) NOT NULL,
  purpose ENUM('registration', 'password_reset') NOT NULL,
  code_hash VARCHAR(255) NOT NULL,
  expires_at DATETIME NOT NULL,
  used_at DATETIME NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  INDEX idx_otp_identifier_purpose (identifier, purpose),
  INDEX idx_otp_user_purpose (user_id, purpose),
  CONSTRAINT fk_otp_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS tenant_profiles (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT UNSIGNED NOT NULL UNIQUE,
  nin_last4 VARCHAR(4) NULL,
  kyc_status ENUM('unverified', 'pending', 'verified', 'rejected') NOT NULL DEFAULT 'unverified',
  next_of_kin_name VARCHAR(255) NULL,
  next_of_kin_phone VARCHAR(50) NULL,
  next_of_kin_relationship VARCHAR(100) NULL,
  emergency_contact_name VARCHAR(255) NULL,
  emergency_contact_phone VARCHAR(50) NULL,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_tenant_profile_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS user_preferences (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT UNSIGNED NOT NULL UNIQUE,
  biometric_enabled TINYINT(1) NOT NULL DEFAULT 0,
  push_notifications TINYINT(1) NOT NULL DEFAULT 1,
  email_notifications TINYINT(1) NOT NULL DEFAULT 1,
  sms_notifications TINYINT(1) NOT NULL DEFAULT 1,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  CONSTRAINT fk_user_prefs_user FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
);

-- 11. Stage 4 Tables: Settlement Accounts, Payments & Receipts
CREATE TABLE IF NOT EXISTS settlement_accounts (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  landlord_id BIGINT UNSIGNED NOT NULL,
  bank_name VARCHAR(120) NOT NULL,
  account_number VARCHAR(20) NOT NULL,
  account_name VARCHAR(255) NOT NULL,
  is_primary TINYINT(1) NOT NULL DEFAULT 0,
  status ENUM('active', 'inactive') NOT NULL DEFAULT 'active',
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_sa_landlord (landlord_id),
  CONSTRAINT fk_sa_landlord FOREIGN KEY (landlord_id) REFERENCES users(id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS payments (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  tenancy_id BIGINT UNSIGNED NOT NULL,
  rent_schedule_id BIGINT UNSIGNED NULL,
  property_id BIGINT UNSIGNED NOT NULL,
  unit_id BIGINT UNSIGNED NOT NULL,
  tenant_id BIGINT UNSIGNED NOT NULL,
  recorded_by BIGINT UNSIGNED NULL,
  verified_by BIGINT UNSIGNED NULL,
  receipt_ref VARCHAR(100) NULL UNIQUE,
  transaction_ref VARCHAR(120) NOT NULL UNIQUE,
  channel ENUM('cash', 'bank_transfer', 'paystack_transfer', 'paystack_card', 'pos') NOT NULL,
  category ENUM('rent', 'service_charge', 'q4_levy', 'caution_deposit') NOT NULL DEFAULT 'rent',
  amount DECIMAL(15, 2) NOT NULL DEFAULT 0.00,
  payment_date DATE NOT NULL,
  status ENUM('PENDING_VERIFICATION', 'VERIFIED', 'REJECTED') NOT NULL DEFAULT 'PENDING_VERIFICATION',
  rejection_reason TEXT NULL,
  verified_at DATETIME NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
  INDEX idx_payments_tenancy (tenancy_id),
  INDEX idx_payments_tenant (tenant_id),
  INDEX idx_payments_status (status),
  CONSTRAINT fk_pay_tenancy FOREIGN KEY (tenancy_id) REFERENCES tenancies(id) ON DELETE CASCADE,
  CONSTRAINT fk_pay_schedule FOREIGN KEY (rent_schedule_id) REFERENCES rent_schedules(id) ON DELETE SET NULL,
  CONSTRAINT fk_pay_property FOREIGN KEY (property_id) REFERENCES properties(id) ON DELETE CASCADE,
  CONSTRAINT fk_pay_unit FOREIGN KEY (unit_id) REFERENCES units(id) ON DELETE CASCADE,
  CONSTRAINT fk_pay_tenant FOREIGN KEY (tenant_id) REFERENCES users(id) ON DELETE CASCADE,
  CONSTRAINT fk_pay_recorded_by FOREIGN KEY (recorded_by) REFERENCES users(id) ON DELETE SET NULL,
  CONSTRAINT fk_pay_verified_by FOREIGN KEY (verified_by) REFERENCES users(id) ON DELETE SET NULL
);

CREATE TABLE IF NOT EXISTS receipts (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  payment_id BIGINT UNSIGNED NOT NULL UNIQUE,
  receipt_number VARCHAR(100) NOT NULL UNIQUE,
  signature_hash VARCHAR(255) NOT NULL,
  qr_payload TEXT NOT NULL,
  issued_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  CONSTRAINT fk_receipt_payment FOREIGN KEY (payment_id) REFERENCES payments(id) ON DELETE CASCADE
);

-- 12. Stage 5 Tables: Maintenance triage, notices, notifications,
--     reminders & messaging (depends on users, properties, units,
--     tenancies; rent_schedules + payments from Stage 4 are read by
--     the cron jobs in src/jobs/)

-- Maintenance tickets -------------------------------------------------------
-- One row per reported issue. status holds ONLY the current state; the
-- full history lives in maintenance_timeline_logs (next table).
--
-- status doubles as the brief's 4-stage timeline:
--   open         = "Submitted"
--   acknowledged = "Acknowledged"
--   in_progress  = "Technician Assigned"  (entered by quote-dispatch/assign)
--   resolved     = "Resolved"
--   reopened     = extra from the original requirements (tenant rejection loop)
-- "Scheduled" is NOT a status: it means in_progress WITH an
-- expected_resolution_date (a list filter, see idx below).
CREATE TABLE IF NOT EXISTS maintenance_tickets (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  property_id BIGINT UNSIGNED NOT NULL,
  unit_id BIGINT UNSIGNED NOT NULL,
  tenancy_id BIGINT UNSIGNED NOT NULL,
  reported_by BIGINT UNSIGNED NOT NULL,

  title VARCHAR(255) NOT NULL,
  description TEXT NOT NULL,
  category ENUM('plumbing','electrical','structural','appliance','other')
    NOT NULL DEFAULT 'other',
  urgency ENUM('low','medium','high') NOT NULL DEFAULT 'medium',
  photos JSON NULL,

  status ENUM('open','acknowledged','in_progress','resolved','reopened')
    NOT NULL DEFAULT 'open',

  -- Artisan quote + dispatch (POST /api/maintenance/:id/quote-dispatch).
  -- Staff records the artisan's quote in NGN, then Approve & Dispatch:
  -- that single action writes quote_amount + quoted_at + dispatched_at,
  -- assigns the artisan, sets expected_resolution_date and moves status
  -- to in_progress ("Technician Assigned").
  quote_amount DECIMAL(12,2) NULL,          -- NGN
  quoted_at DATETIME NULL,
  dispatched_at DATETIME NULL,

  -- Assignment: EITHER assigned_to (internal caretaker/landlord) OR
  -- external artisan name + phone. Direct assignment (extra requirement)
  -- and dispatch both write these.
  assigned_to BIGINT UNSIGNED NULL,
  external_artisan_name VARCHAR(150) NULL,
  external_artisan_phone VARCHAR(20) NULL,
  assigned_by BIGINT UNSIGNED NULL,
  assigned_at DATETIME NULL,
  expected_resolution_date DATE NULL,        -- also the "Scheduled" filter

  -- Resolution and tenant confirmation are deliberately SEPARATE:
  -- staff set resolved_at/resolved_by, the tenant later sets
  -- confirmed_at/confirmed_by. Status stays 'resolved' either way.
  resolved_at DATETIME NULL,
  resolved_by BIGINT UNSIGNED NULL,
  confirmed_at DATETIME NULL,
  confirmed_by BIGINT UNSIGNED NULL,

  -- Latest reopen facts (a ticket may be reopened more than once).
  reopened_at DATETIME NULL,
  reopen_reason TEXT NULL,

  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,

  FOREIGN KEY (property_id) REFERENCES properties(id),
  FOREIGN KEY (unit_id) REFERENCES units(id),
  FOREIGN KEY (tenancy_id) REFERENCES tenancies(id),
  FOREIGN KEY (reported_by) REFERENCES users(id),
  FOREIGN KEY (assigned_to) REFERENCES users(id),
  FOREIGN KEY (assigned_by) REFERENCES users(id),
  FOREIGN KEY (resolved_by) REFERENCES users(id),
  FOREIGN KEY (confirmed_by) REFERENCES users(id),

  -- Composite first: hottest queries are "open tickets for property"
  -- and the Scheduled view (in_progress + expected date).
  INDEX idx_tickets_property_status (property_id, status),
  INDEX idx_tickets_scheduled (status, expected_resolution_date),
  INDEX idx_tickets_unit (unit_id),
  INDEX idx_tickets_tenancy (tenancy_id),
  INDEX idx_tickets_reporter (reported_by),
  INDEX idx_tickets_assignee (assigned_to)
) ENGINE=InnoDB;

-- Maintenance timeline logs (append-only history) ---------------------------
-- Every comment, status change, assignment, quote/dispatch, resolution,
-- confirmation and reopening writes ONE row here. Rows are never UPDATEd
-- or DELETEd (except by cascade when the ticket itself goes away).
--
-- old_status/new_status are VARCHAR, not ENUM: history must never become
-- invalid when the status set evolves.
CREATE TABLE IF NOT EXISTS maintenance_timeline_logs (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  ticket_id BIGINT UNSIGNED NOT NULL,
  author_id BIGINT UNSIGNED NOT NULL,
  update_type ENUM(
    'comment','status_change','assignment','quote_dispatch',
    'resolution','confirmation','reopening'
  ) NOT NULL,
  old_status VARCHAR(20) NULL,
  new_status VARCHAR(20) NULL,
  message TEXT NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,

  FOREIGN KEY (ticket_id) REFERENCES maintenance_tickets(id) ON DELETE CASCADE,
  FOREIGN KEY (author_id) REFERENCES users(id),

  INDEX idx_timeline_ticket (ticket_id)
) ENGINE=InnoDB;

-- Notices / announcements --------------------------------------------------
-- Published once by the landlord; targeting decides who receives it.
-- Fan-out (one notifications row per recipient) happens in the same
-- transaction as this insert.
-- Categories cover the brief: arrears demand letters, renewal notices,
-- facility announcements. created_at IS the publish time.
CREATE TABLE IF NOT EXISTS notices_announcements (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  property_id BIGINT UNSIGNED NOT NULL,
  created_by BIGINT UNSIGNED NOT NULL,

  title VARCHAR(255) NOT NULL,
  message TEXT NOT NULL,
  category ENUM('general','maintenance','rent','safety','event','other')
    NOT NULL DEFAULT 'general',

  effective_date DATE NULL,
  attachment_url VARCHAR(500) NULL,
  payment_link_url VARCHAR(500) NULL,        -- "Send Payment Link" action

  -- all_tenants: everyone with an active tenancy on the property
  -- specific_tenants: target_tenants JSON holds user ids
  -- specific_units:   target_units JSON holds unit ids
  target_type ENUM('all_tenants','specific_tenants','specific_units')
    NOT NULL DEFAULT 'all_tenants',
  target_tenants JSON NULL,
  target_units JSON NULL,

  -- 0/1: acknowledgement is optional per notice (extra requirement;
  -- not an endpoint in the brief, but part of the original spec).
  requires_acknowledgement TINYINT(1) NOT NULL DEFAULT 0,

  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,

  FOREIGN KEY (property_id) REFERENCES properties(id),
  FOREIGN KEY (created_by) REFERENCES users(id),

  INDEX idx_notices_property_created (property_id, created_at)
) ENGINE=InnoDB;

-- Notice acknowledgements --------------------------------------------------
-- The ACTIVE "I have read and understood" action - separate from
-- delivery (notifications.delivered_at) and reading
-- (notifications.read_at). All three timestamps are independent.
--
-- UNIQUE(notice_id, user_id) makes re-acknowledgement a no-op:
-- INSERT IGNORE can be called safely any number of times.
CREATE TABLE IF NOT EXISTS notice_acknowledgements (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  notice_id BIGINT UNSIGNED NOT NULL,
  user_id BIGINT UNSIGNED NOT NULL,
  acknowledged_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,

  FOREIGN KEY (notice_id) REFERENCES notices_announcements(id) ON DELETE CASCADE,
  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,

  UNIQUE KEY uq_notice_ack (notice_id, user_id)
) ENGINE=InnoDB;

-- Notifications -------------------------------------------------------------
-- The in-app inbox AND the delivery record for every alert we dispatch
-- (ticket events, notice fan-out, cron reminders, chat activity).
--
-- delivered_at = row exists (insert == delivery to the inbox)
-- read_at      = user opened it
-- channel      = the push channel used alongside the in-app record:
--                'in_app' | 'email' | 'whatsapp' (future provider)
--
-- dedupe_key is the idempotency weapon: UNIQUE(user_id, dedupe_key) plus
-- INSERT IGNORE means a cron job that runs twice sends exactly one
-- notification. Rows with dedupe_key = NULL never collide (MySQL unique
-- indexes treat NULL as distinct), so event notifications without a key
-- are free to repeat. Reminder keys embed the milestone so 30/20/15/7/3
-- are each one-shot: 'rent_reminder:<schedule_id>:30' etc.
--
-- reference_type + reference_id are a polymorphic pointer
-- ('ticket' -> maintenance_tickets.id, 'notice' -> notices_announcements.id,
--  'tenancy' -> tenancies.id, 'rent_schedule' -> ...) spanning several
-- tables - a foreign key cannot point at several tables, so integrity
-- there is enforced by application code.
CREATE TABLE IF NOT EXISTS notifications (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT UNSIGNED NOT NULL,

  -- VARCHAR, not ENUM: adding a new notification kind is a code change,
  -- not an ALTER TABLE migration.
  type VARCHAR(50) NOT NULL,
  title VARCHAR(255) NOT NULL,
  body TEXT NULL,

  reference_type VARCHAR(30) NULL,
  reference_id BIGINT UNSIGNED NULL,
  dedupe_key VARCHAR(255) NULL,
  channel VARCHAR(20) NOT NULL DEFAULT 'in_app',

  delivered_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  read_at DATETIME NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,

  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,

  UNIQUE KEY uq_notification_dedupe (user_id, dedupe_key),
  INDEX idx_notifications_user_created (user_id, created_at),
  INDEX idx_notifications_reference (reference_type, reference_id)
) ENGINE=InnoDB;

-- Reminder settings ---------------------------------------------------------
-- GET / PATCH /api/reminders/settings (caller-scoped: each landlord has
-- exactly one row). The Web Automated Reminders Engine edits these.
--
-- JSON defaults are supplied by the application on first GET (MySQL
-- cannot default JSON columns portably), NOT by this schema:
--   reminder_days: [30, 20, 15, 7, 3]   (days before rent due date)
--   channels:      { "in_app": true, "email": true, "whatsapp": false }
CREATE TABLE IF NOT EXISTS reminder_settings (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  user_id BIGINT UNSIGNED NOT NULL,          -- the landlord who owns it

  reminder_days JSON NOT NULL,
  overdue_enabled TINYINT(1) NOT NULL DEFAULT 1,
  renewal_enabled TINYINT(1) NOT NULL DEFAULT 1,
  channels JSON NOT NULL,

  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,
  updated_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,

  FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE,
  UNIQUE KEY uq_reminder_settings_user (user_id)
) ENGINE=InnoDB;

-- Conversations -------------------------------------------------------------
-- Direct two-party threads: Tenant<->Caretaker and Tenant<->Landlord,
-- scoped to a property. last_message_at is denormalized so the Mobile
-- Messages list sorts threads without scanning messages.
--
-- The app guarantees staff_id is a caretaker (property_caretakers) or the
-- landlord (properties.landlord_id) of property_id - two FKs cannot
-- express "one or the other", so that rule lives in code.
CREATE TABLE IF NOT EXISTS conversations (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  property_id BIGINT UNSIGNED NOT NULL,
  tenant_id BIGINT UNSIGNED NOT NULL,
  staff_id BIGINT UNSIGNED NOT NULL,
  last_message_at DATETIME NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,

  FOREIGN KEY (property_id) REFERENCES properties(id),
  FOREIGN KEY (tenant_id) REFERENCES users(id) ON DELETE CASCADE,
  FOREIGN KEY (staff_id) REFERENCES users(id) ON DELETE CASCADE,

  UNIQUE KEY uq_conversation (property_id, tenant_id, staff_id),
  INDEX idx_conversations_tenant (tenant_id, last_message_at),
  INDEX idx_conversations_staff (staff_id, last_message_at)
) ENGINE=InnoDB;

-- Messages ------------------------------------------------------------------
-- read_at drives the unread badge counts on the Mobile Messages screen
-- (NULL = unread). The sender's own messages are excluded from their
-- badge count in application code.
CREATE TABLE IF NOT EXISTS messages (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  conversation_id BIGINT UNSIGNED NOT NULL,
  sender_id BIGINT UNSIGNED NOT NULL,
  body TEXT NOT NULL,
  read_at DATETIME NULL,
  created_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP,

  FOREIGN KEY (conversation_id) REFERENCES conversations(id) ON DELETE CASCADE,
  FOREIGN KEY (sender_id) REFERENCES users(id) ON DELETE CASCADE,

  INDEX idx_messages_thread (conversation_id, created_at),
  INDEX idx_messages_unread (conversation_id, read_at)
) ENGINE=InnoDB;

-- 13. Idempotent Column & Table Patch for Existing Databases
DROP PROCEDURE IF EXISTS rc_schema_patch;
DELIMITER $$
CREATE PROCEDURE rc_schema_patch()
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'properties' AND COLUMN_NAME = 'landlord_id'
  ) THEN
    ALTER TABLE properties ADD COLUMN landlord_id BIGINT UNSIGNED NULL AFTER id;
  END IF;

  IF EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'properties' AND COLUMN_NAME = 'owner_id'
  ) THEN
    UPDATE properties SET landlord_id = owner_id WHERE landlord_id IS NULL AND owner_id IS NOT NULL;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'properties' AND COLUMN_NAME = 'property_type'
  ) THEN
    ALTER TABLE properties ADD COLUMN property_type VARCHAR(100) NULL AFTER name;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'properties' AND COLUMN_NAME = 'total_units'
  ) THEN
    ALTER TABLE properties ADD COLUMN total_units INT UNSIGNED NOT NULL DEFAULT 0 AFTER property_type;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'properties' AND COLUMN_NAME = 'rent_per_unit'
  ) THEN
    ALTER TABLE properties ADD COLUMN rent_per_unit DECIMAL(15, 2) NOT NULL DEFAULT 0.00 AFTER total_units;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'properties' AND COLUMN_NAME = 'description'
  ) THEN
    ALTER TABLE properties ADD COLUMN description TEXT NULL AFTER rent_per_unit;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'properties' AND COLUMN_NAME = 'country'
  ) THEN
    ALTER TABLE properties ADD COLUMN country VARCHAR(100) NOT NULL DEFAULT 'Nigeria' AFTER state;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'units' AND COLUMN_NAME = 'unit_type'
  ) THEN
    ALTER TABLE units ADD COLUMN unit_type VARCHAR(100) NULL AFTER unit_number;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'units' AND COLUMN_NAME = 'bedrooms'
  ) THEN
    ALTER TABLE units ADD COLUMN bedrooms INT UNSIGNED NOT NULL DEFAULT 0 AFTER rent_amount;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'units' AND COLUMN_NAME = 'bathrooms'
  ) THEN
    ALTER TABLE units ADD COLUMN bathrooms DECIMAL(4, 1) NOT NULL DEFAULT 0.0 AFTER bedrooms;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'units' AND COLUMN_NAME = 'status'
  ) THEN
    ALTER TABLE units ADD COLUMN status ENUM('active', 'inactive') NOT NULL DEFAULT 'active' AFTER occupancy_status;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'property_caretakers' AND COLUMN_NAME = 'assigned_by'
  ) THEN
    ALTER TABLE property_caretakers ADD COLUMN assigned_by BIGINT UNSIGNED NULL AFTER caretaker_id;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'property_caretakers' AND COLUMN_NAME = 'can_manage_maintenance'
  ) THEN
    ALTER TABLE property_caretakers ADD COLUMN can_manage_maintenance TINYINT(1) NOT NULL DEFAULT 0 AFTER status;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'property_caretakers' AND COLUMN_NAME = 'can_record_cash_payments'
  ) THEN
    ALTER TABLE property_caretakers ADD COLUMN can_record_cash_payments TINYINT(1) NOT NULL DEFAULT 0 AFTER can_manage_maintenance;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invitations' AND COLUMN_NAME = 'agreed_rent'
  ) THEN
    ALTER TABLE invitations ADD COLUMN agreed_rent DECIMAL(15, 2) NULL AFTER role;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invitations' AND COLUMN_NAME = 'caution_deposit'
  ) THEN
    ALTER TABLE invitations ADD COLUMN caution_deposit DECIMAL(15, 2) NULL AFTER agreed_rent;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invitations' AND COLUMN_NAME = 'can_manage_maintenance'
  ) THEN
    ALTER TABLE invitations ADD COLUMN can_manage_maintenance TINYINT(1) NOT NULL DEFAULT 0 AFTER caution_deposit;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'invitations' AND COLUMN_NAME = 'can_record_cash_payments'
  ) THEN
    ALTER TABLE invitations ADD COLUMN can_record_cash_payments TINYINT(1) NOT NULL DEFAULT 0 AFTER can_manage_maintenance;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tenancies' AND COLUMN_NAME = 'agreement_ref'
  ) THEN
    ALTER TABLE tenancies ADD COLUMN agreement_ref VARCHAR(100) NULL AFTER id;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tenancies' AND COLUMN_NAME = 'service_charge'
  ) THEN
    ALTER TABLE tenancies ADD COLUMN service_charge DECIMAL(15, 2) NOT NULL DEFAULT 0.00 AFTER rent_amount;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tenancies' AND COLUMN_NAME = 'caution_deposit'
  ) THEN
    ALTER TABLE tenancies ADD COLUMN caution_deposit DECIMAL(15, 2) NOT NULL DEFAULT 0.00 AFTER service_charge;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tenancies' AND COLUMN_NAME = 'payment_frequency'
  ) THEN
    ALTER TABLE tenancies
      ADD COLUMN payment_frequency ENUM('monthly', 'quarterly', 'semi_annually', 'annually')
      NOT NULL DEFAULT 'annually' AFTER caution_deposit;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tenancies' AND COLUMN_NAME = 'lease_document_url'
  ) THEN
    ALTER TABLE tenancies ADD COLUMN lease_document_url VARCHAR(500) NULL AFTER payment_frequency;
  END IF;

  -- -----------------------------------------------------------
  -- Drift reconciliation (consolidated from the former
  -- database/live_drift_fix.sql). Same guard style as above: each
  -- block runs only where an existing database is behind this file,
  -- so re-importing schema.sql never touches a database that is
  -- already current.
  -- -----------------------------------------------------------

  -- properties.owner_id: propertyController INSERTs (owner_id, landlord_id).
  -- Databases built from older files lack owner_id entirely; add it and
  -- backfill from landlord_id so that INSERT works everywhere.
  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'properties' AND COLUMN_NAME = 'owner_id'
  ) THEN
    ALTER TABLE properties ADD COLUMN owner_id BIGINT UNSIGNED NULL AFTER landlord_id;
    UPDATE properties SET owner_id = landlord_id WHERE owner_id IS NULL AND landlord_id IS NOT NULL;
  END IF;

  -- users.role: widen to the 6 values (property_manager + artisan for RBAC).
  -- Never shrink live - existing rows may already use them.
  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users'
      AND COLUMN_NAME = 'role' AND COLUMN_TYPE LIKE '%property_manager%'
  ) THEN
    ALTER TABLE users
      MODIFY COLUMN role ENUM('landlord', 'property_manager', 'tenant', 'caretaker', 'artisan', 'admin')
      NOT NULL DEFAULT 'landlord';
  END IF;

  -- users.account_status: add 'inactive' (this file allows it; older
  -- databases only had active/suspended).
  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users'
      AND COLUMN_NAME = 'account_status' AND COLUMN_TYPE LIKE '%inactive%'
  ) THEN
    ALTER TABLE users
      MODIFY COLUMN account_status ENUM('active', 'suspended', 'inactive') NOT NULL DEFAULT 'active';
  END IF;

  -- users.phone: widen VARCHAR(20) -> VARCHAR(50) to match this file
  -- (widening preserves existing values and the unique index).
  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'users'
      AND COLUMN_NAME = 'phone' AND COLUMN_TYPE LIKE 'varchar(50)%'
  ) THEN
    ALTER TABLE users MODIFY COLUMN phone VARCHAR(50) NULL;
  END IF;

  -- audit_logs: columns written by authController on every login.
  -- Without them every login logs "Audit log write failed: Unknown
  -- column 'entity_type'". The live-only description column is kept
  -- (data) and now also declared by this file's CREATE TABLE.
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

  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'audit_logs' AND COLUMN_NAME = 'description'
  ) THEN
    ALTER TABLE audit_logs ADD COLUMN description TEXT NULL AFTER metadata;
  END IF;

  -- updated_at columns this file defines but older databases lack.
  -- No application code writes them yet - preventive: the first
  -- UPDATE ... SET updated_at on these tables would otherwise fail.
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

  -- tenancies.agreement_ref UNIQUE index: this file declares the
  -- column UNIQUE; older databases had no index at all, so duplicate
  -- agreement references were possible.
  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.STATISTICS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tenancies' AND COLUMN_NAME = 'agreement_ref'
  ) THEN
    ALTER TABLE tenancies ADD UNIQUE INDEX uq_tenancies_agreement_ref (agreement_ref);
  END IF;

  -- tenancies.payment_frequency: standardise the enum on the spelling
  -- used by this file, the API validator (tenancyController) and
  -- tenant_invitations - 'semi_annually' - which some databases
  -- shipped as 'biannually'. MySQL enums are literal, so the mismatch
  -- made "pay every 6 months" fail with error 1265 (HTTP 500).
  IF NOT EXISTS (
    SELECT 1 FROM INFORMATION_SCHEMA.COLUMNS
    WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = 'tenancies'
      AND COLUMN_NAME = 'payment_frequency' AND COLUMN_TYPE LIKE '%semi_annually%'
  ) THEN
    UPDATE tenancies SET payment_frequency = 'semi_annually' WHERE payment_frequency = 'biannually';
    ALTER TABLE tenancies
      MODIFY COLUMN payment_frequency ENUM('monthly', 'quarterly', 'semi_annually', 'annually')
      NOT NULL DEFAULT 'annually';
  END IF;

  -- ...and align the DEFAULT with this file, the tenant_invitations
  -- default and the invitation API fallback (all 'annually').
  -- BEHAVIOUR CHANGE: inserts that omit payment_frequency now get
  -- 'annually' instead of 'monthly' - notably the register-via-
  -- invitation path (authController:474), which does not set it.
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

CALL rc_schema_patch();
DROP PROCEDURE IF EXISTS rc_schema_patch;