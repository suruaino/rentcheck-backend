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

-- 12. Idempotent Column & Table Patch for Existing Databases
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
END$$
DELIMITER ;

CALL rc_schema_patch();
DROP PROCEDURE IF EXISTS rc_schema_patch;