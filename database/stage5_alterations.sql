USE rentcheck_db;

-- ============================================================
-- Stage 5: maintenance triage, notices, messaging & reminders
-- Spec: brief table set = maintenance_tickets,
--       maintenance_timeline_logs, notices_announcements,
--       notifications, reminder_settings, conversations, messages
-- Depends on: users, properties, units, tenancies, property_caretakers
-- NOTE: rent_schedules + payments (from origin/main) ARE present on
--       this branch (merged) - the rent-reminder engine reads them.
-- ============================================================

-- 1. Maintenance tickets ---------------------------------------------------
-- One row per reported issue. status holds ONLY the current state; the
-- full history lives in maintenance_timeline_logs (table 2).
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

-- 2. Maintenance timeline logs (append-only history) -----------------------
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

-- 3. Notices / announcements ----------------------------------------------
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

-- 4. Notice acknowledgements ----------------------------------------------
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

-- 5. Notifications ---------------------------------------------------------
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

-- 6. Reminder settings -----------------------------------------------------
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

-- 7. Conversations ---------------------------------------------------------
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

-- 8. Messages --------------------------------------------------------------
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

-- ============================================================
-- Cleanup (OPTIONAL): only if you applied an older draft of this
-- file that used the pre-brief table names. Run manually, THEN
-- apply this file again:
--
--   DROP TABLE IF EXISTS notice_acknowledgements;
--   DROP TABLE IF EXISTS notices;
--   DROP TABLE IF EXISTS ticket_updates;
-- ============================================================
