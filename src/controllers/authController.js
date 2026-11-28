import crypto from 'crypto';
import bcrypt from 'bcryptjs';
import jwt from 'jsonwebtoken';
import pool from '../config/db.js';
import { AppError } from '../utils/AppError.js';
import { successResponse } from '../utils/response.js';

const OTP_TTL_MINUTES = 10;
const INVITED_ROLES = new Set(['tenant', 'caretaker']);

const getUserId = (req) => req.user?.id ?? req.user?.userId;

const signToken = (userId) => {
  const secret = process.env.JWT_SECRET;
  if (!secret) {
    throw new AppError('JWT_SECRET is not configured', 500);
  }

  return jwt.sign({ id: userId }, secret, {
    expiresIn: process.env.JWT_EXPIRES_IN || '7d',
  });
};

const generateOtpCode = () => crypto.randomInt(100000, 999999).toString();

const hashOtp = (otp) => crypto.createHash('sha256').update(String(otp)).digest('hex');

const normalizeIdentifier = (raw) => {
  const value = String(raw || '').trim();
  if (!value) return '';
  return value.includes('@') ? value.toLowerCase() : value;
};

const parseNameFields = ({ fullName, full_name, firstName, lastName, first_name, last_name }) => {
  let resolvedFirst = firstName ?? first_name;
  let resolvedLast = lastName ?? last_name;

  const rawFull = fullName ?? full_name;
  if ((!resolvedFirst || resolvedLast === undefined || resolvedLast === null) && rawFull) {
    const parts = String(rawFull).trim().split(/\s+/).filter(Boolean);
    if (!resolvedFirst && parts.length > 0) {
      resolvedFirst = parts[0];
    }
    if (resolvedLast === undefined || resolvedLast === null) {
      resolvedLast = parts.length > 1 ? parts.slice(1).join(' ') : '';
    }
  }

  return {
    firstName: resolvedFirst ? String(resolvedFirst).trim() : '',
    lastName: resolvedLast !== undefined && resolvedLast !== null ? String(resolvedLast).trim() : '',
  };
};

const formatUser = (row, tenantProfile = null, preferences = null) => {
  const firstName = row.first_name ?? '';
  const lastName = row.last_name ?? '';
  const fullName = [firstName, lastName].filter(Boolean).join(' ').trim();

  return {
    id: row.id,
    fullName,
    firstName,
    lastName,
    email: row.email,
    phone: row.phone,
    role: row.role,
    estateTitle: row.estate_title,
    title: row.title,
    accountStatus: row.account_status,
    emailVerifiedAt: row.email_verified_at,
    createdAt: row.created_at,
    tenantProfile: tenantProfile
      ? {
          ninLast4: tenantProfile.nin_last4,
          kycStatus: tenantProfile.kyc_status,
          nextOfKinName: tenantProfile.next_of_kin_name,
          nextOfKinPhone: tenantProfile.next_of_kin_phone,
          nextOfKinRelationship: tenantProfile.next_of_kin_relationship,
          emergencyContactName: tenantProfile.emergency_contact_name,
          emergencyContactPhone: tenantProfile.emergency_contact_phone,
        }
      : null,
    preferences: preferences
      ? {
          biometricEnabled: Boolean(preferences.biometric_enabled),
          pushNotifications: Boolean(preferences.push_notifications),
          emailNotifications: Boolean(preferences.email_notifications),
          smsNotifications: Boolean(preferences.sms_notifications),
        }
      : {
          biometricEnabled: false,
          pushNotifications: true,
          emailNotifications: true,
          smsNotifications: true,
        },
  };
};

const loadUserExtras = async (userId, db = pool) => {
  const [[tenantProfile]] = await db.query(
    `SELECT nin_last4, kyc_status, next_of_kin_name, next_of_kin_phone,
            next_of_kin_relationship, emergency_contact_name, emergency_contact_phone
     FROM tenant_profiles
     WHERE user_id = ?
     LIMIT 1`,
    [userId]
  );

  const [[preferences]] = await db.query(
    `SELECT biometric_enabled, push_notifications, email_notifications, sms_notifications
     FROM user_preferences
     WHERE user_id = ?
     LIMIT 1`,
    [userId]
  );

  return {
    tenantProfile: tenantProfile || null,
    preferences: preferences || null,
  };
};

const getRoleRoutingMetadata = async (userId, role) => {
  if (role === 'caretaker') {
    const [assignments] = await pool.query(
      `SELECT property_id, can_manage_maintenance, can_record_cash_payments, status
       FROM property_caretakers
       WHERE caretaker_id = ? AND status != 'revoked'
       ORDER BY id ASC`,
      [userId]
    );

    const propertyIds = assignments.map((row) => Number(row.property_id));
    const canManageMaintenance = assignments.some((row) => Boolean(row.can_manage_maintenance));
    const canRecordCashPayments = assignments.some((row) => Boolean(row.can_record_cash_payments));

    const permissions = [];
    if (canManageMaintenance) permissions.push('manage_maintenance');
    if (canRecordCashPayments) permissions.push('record_cash_payments');

    return {
      dashboard: 'caretaker',
      propertyId: propertyIds[0] ?? null,
      propertyIds,
      permissions,
      permissionFlags: {
        canManageMaintenance,
        canRecordCashPayments,
      },
    };
  }

  if (role === 'tenant') {
    const [tenancies] = await pool.query(
      `SELECT property_id, unit_id
       FROM tenancies
       WHERE tenant_id = ? AND status = 'active'
       ORDER BY id DESC
       LIMIT 1`,
      [userId]
    );

    return {
      dashboard: 'tenant',
      propertyId: tenancies[0]?.property_id ? Number(tenancies[0].property_id) : null,
      unitId: tenancies[0]?.unit_id ? Number(tenancies[0].unit_id) : null,
      permissions: [],
    };
  }

  return {
    dashboard: role === 'admin' ? 'admin' : 'landlord',
    propertyId: null,
    permissions: [],
  };
};

const writeAuditLog = async ({
  userId = null,
  action,
  entityType = null,
  entityId = null,
  metadata = null,
  db = pool,
}) => {
  try {
    await db.query(
      `INSERT INTO audit_logs (user_id, action, entity_type, entity_id, metadata)
       VALUES (?, ?, ?, ?, ?)`,
      [
        userId,
        action,
        entityType,
        entityId !== null && entityId !== undefined ? String(entityId) : null,
        metadata ? JSON.stringify(metadata) : null,
      ]
    );
  } catch (err) {
    console.error('Audit log write failed:', err.message);
  }
};

const issueOtp = async ({ userId = null, identifier, purpose, db = pool }) => {
  const normalizedId = normalizeIdentifier(identifier);
  const otpCode = generateOtpCode();
  const codeHash = hashOtp(otpCode);
  const expiresAt = new Date(Date.now() + OTP_TTL_MINUTES * 60 * 1000);

  await db.query(
    `UPDATE otp_codes
     SET used_at = NOW()
     WHERE identifier = ? AND purpose = ? AND used_at IS NULL`,
    [normalizedId, purpose]
  );

  await db.query(
    `INSERT INTO otp_codes (user_id, identifier, purpose, code_hash, expires_at)
     VALUES (?, ?, ?, ?, ?)`,
    [userId, normalizedId, purpose, codeHash, expiresAt]
  );

  return { otpCode, expiresAt };
};

const verifyOtpRecord = async ({ identifier, purpose, code, markUsed = true, db = pool }) => {
  const normalizedId = normalizeIdentifier(identifier);
  const otpInput = String(code || '').trim();

  const [rows] = await db.query(
    `SELECT id, user_id, code_hash, expires_at, used_at
     FROM otp_codes
     WHERE identifier = ? AND purpose = ?
     ORDER BY id DESC
     LIMIT 1`,
    [normalizedId, purpose]
  );

  if (!rows.length) {
    throw new AppError('No OTP request found for this identifier', 400);
  }

  const record = rows[0];

  if (record.used_at) {
    throw new AppError('This OTP has already been used', 400);
  }

  if (new Date(record.expires_at) <= new Date()) {
    throw new AppError('OTP has expired. Please request a new code.', 400);
  }

  if (record.code_hash !== hashOtp(otpInput)) {
    throw new AppError('Invalid OTP code', 400);
  }

  if (markUsed) {
    await db.query(`UPDATE otp_codes SET used_at = NOW() WHERE id = ?`, [record.id]);
  }

  return record;
};

export const register = async (req, res, next) => {
  const connection = await pool.getConnection();

  try {
    const {
      fullName,
      full_name,
      firstName: rawFirstName,
      lastName: rawLastName,
      first_name,
      last_name,
      email,
      phone,
      password,
      role,
      estateTitle,
      estate_title,
      title,
      inviteToken,
    } = req.body;

    const { firstName, lastName } = parseNameFields({
      fullName,
      full_name,
      firstName: rawFirstName,
      lastName: rawLastName,
      first_name,
      last_name,
    });

    if (!firstName || !password) {
      throw new AppError('fullName (or firstName and lastName) and password are required', 400);
    }

    if (!email && !phone) {
      throw new AppError('Either email or phone is required', 400);
    }

    if (String(password).length < 8) {
      throw new AppError('Password must be at least 8 characters', 400);
    }

    const normalizedEmail = email ? String(email).trim().toLowerCase() : null;
    const normalizedPhone = phone ? String(phone).trim() : null;
    const requestedRole = role ? String(role).trim().toLowerCase() : 'landlord';

    if (INVITED_ROLES.has(requestedRole) && !inviteToken) {
      throw new AppError(
        `An invitation token is required to register as a ${requestedRole}`,
        403
      );
    }

    if (!INVITED_ROLES.has(requestedRole) && requestedRole !== 'landlord') {
      throw new AppError('Invalid role specified for registration', 400);
    }

    await connection.beginTransaction();

    let invitation = null;
    if (inviteToken) {
      const [invites] = await connection.query(
        `SELECT id, property_id, unit_id, invitee_email, invitee_phone, role, agreed_rent, status, expires_at
         FROM invitations
         WHERE token = ?
         LIMIT 1`,
        [String(inviteToken).trim()]
      );

      if (!invites.length) {
        throw new AppError('Invalid invitation token', 400);
      }

      invitation = invites[0];

      if (invitation.status !== 'pending') {
        throw new AppError(`Invitation is already ${invitation.status}`, 400);
      }

      if (new Date(invitation.expires_at) <= new Date()) {
        await connection.query(
          `UPDATE invitations SET status = 'expired' WHERE id = ? AND status = 'pending'`,
          [invitation.id]
        );
        throw new AppError('Invitation token has expired', 400);
      }
    }

    const finalRole = invitation ? invitation.role : requestedRole;

    const conditions = [];
    const params = [];

    if (normalizedEmail) {
      conditions.push('email = ?');
      params.push(normalizedEmail);
    }

    if (normalizedPhone) {
      conditions.push('phone = ?');
      params.push(normalizedPhone);
    }

    const [existingUsers] = await connection.query(
      `SELECT id, email, phone FROM users WHERE ${conditions.join(' OR ')} LIMIT 1`,
      params
    );

    if (existingUsers.length > 0) {
      throw new AppError('An account with that email or phone already exists', 409);
    }

    const passwordHash = await bcrypt.hash(String(password), 12);
    const resolvedEstateTitle = estateTitle ?? estate_title ?? null;

    const [result] = await connection.query(
      `INSERT INTO users (
         first_name,
         last_name,
         email,
         phone,
         password_hash,
         role,
         estate_title,
         title,
         account_status,
         email_verified_at
       )
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL)`,
      [
        firstName,
        lastName,
        normalizedEmail,
        normalizedPhone,
        passwordHash,
        finalRole,
        resolvedEstateTitle ? String(resolvedEstateTitle).trim() : null,
        title ? String(title).trim() : null,
      ]
    );

    const userId = result.insertId;

    await connection.query(
      `INSERT INTO user_preferences (user_id) VALUES (?)
       ON DUPLICATE KEY UPDATE user_id = user_id`,
      [userId]
    );

    if (finalRole === 'tenant') {
      await connection.query(
        `INSERT INTO tenant_profiles (user_id) VALUES (?)
         ON DUPLICATE KEY UPDATE user_id = user_id`,
        [userId]
      );
    }

    const primaryIdentifier = normalizedEmail || normalizedPhone;
    const { otpCode, expiresAt } = await issueOtp({
      userId,
      identifier: primaryIdentifier,
      purpose: 'registration',
      db: connection,
    });

    await writeAuditLog({
      userId,
      action: 'USER_REGISTERED',
      entityType: 'user',
      entityId: userId,
      metadata: {
        role: finalRole,
        email: normalizedEmail,
        phone: normalizedPhone,
        otpExpiresAt: expiresAt.toISOString(),
      },
      db: connection,
    });

    if (invitation) {
      await connection.query(
        `UPDATE invitations SET status = 'accepted' WHERE id = ?`,
        [invitation.id]
      );

      if (finalRole === 'caretaker') {
        await connection.query(
          `INSERT INTO property_caretakers (
             property_id,
             caretaker_id,
             can_manage_maintenance,
             can_record_cash_payments,
             status
           )
           VALUES (?, ?, 1, 0, 'active')
           ON DUPLICATE KEY UPDATE status = 'active'`,
          [invitation.property_id, userId]
        );
      } else if (finalRole === 'tenant' && invitation.unit_id) {
        const [[unitRow]] = await connection.query(
          `SELECT rent_amount FROM units WHERE id = ? LIMIT 1`,
          [invitation.unit_id]
        );

        const resolvedRent =
          invitation.agreed_rent !== null && invitation.agreed_rent !== undefined
            ? invitation.agreed_rent
            : (unitRow?.rent_amount ?? 0);

        await connection.query(
          `INSERT INTO tenancies (
             tenant_id,
             property_id,
             unit_id,
             rent_amount,
             start_date,
             status
           )
           VALUES (?, ?, ?, ?, CURDATE(), 'active')`,
          [userId, invitation.property_id, invitation.unit_id, resolvedRent]
        );

        await connection.query(
          `UPDATE units SET occupancy_status = 'occupied' WHERE id = ?`,
          [invitation.unit_id]
        );
      }
    }

    await connection.commit();

    const [users] = await connection.query(
      `SELECT id, first_name, last_name, email, phone, role, estate_title, title,
              account_status, email_verified_at, created_at
       FROM users
       WHERE id = ?
       LIMIT 1`,
      [userId]
    );

   const extras = await loadUserExtras(userId, connection);
    const user = formatUser(users[0], extras.tenantProfile, extras.preferences);
    const token = signToken(user.id);
    const routing = await getRoleRoutingMetadata(user.id, user.role);

    const responseData = {
      user,
      token,
      routing,
      otpRequired: true,
      otpExpiresAt: expiresAt.toISOString(),
    };

    if (process.env.NODE_ENV !== 'production') {
      responseData.devOtp = otpCode;
    }

    return successResponse(res, 'Account created successfully', responseData, 201);
  } catch (err) {
    await connection.rollback();
    return next(err);
  } finally {
    connection.release();
  }
};

export const login = async (req, res, next) => {
  try {
    const { email, phone, identifier, password } = req.body;
    const loginValue = String(identifier || email || phone || '').trim();

    if (!loginValue || !password) {
      throw new AppError('Email/phone and password are required', 400);
    }

    const isEmail = loginValue.includes('@');
    const normalizedValue = isEmail ? loginValue.toLowerCase() : loginValue;

    const [users] = await pool.query(
      `SELECT id, first_name, last_name, email, phone, password_hash, role,
              estate_title, title, account_status, email_verified_at, created_at
       FROM users
       WHERE ${isEmail ? 'LOWER(email) = ?' : 'phone = ?'}
       LIMIT 1`,
      [normalizedValue]
    );

    if (!users.length) {
      throw new AppError('Invalid credentials', 401);
    }

    const userRow = users[0];

    if (userRow.account_status !== 'active') {
      throw new AppError(`Account is ${userRow.account_status}. Contact support.`, 403);
    }

    const passwordMatches = await bcrypt.compare(String(password), userRow.password_hash);
    if (!passwordMatches) {
      throw new AppError('Invalid credentials', 401);
    }

    const token = signToken(userRow.id);
    const extras = await loadUserExtras(userRow.id);
    const user = formatUser(userRow, extras.tenantProfile, extras.preferences);
    const routing = await getRoleRoutingMetadata(userRow.id, userRow.role);

    await writeAuditLog({
      userId: userRow.id,
      action: 'USER_LOGIN',
      entityType: 'user',
      entityId: userRow.id,
    });

    return successResponse(res, 'Login successful', {
      user,
      token,
      routing,
    });
  } catch (err) {
    return next(err);
  }
};

export const logout = async (req, res, next) => {
  try {
    const userId = getUserId(req);
    if (userId) {
      await writeAuditLog({
        userId,
        action: 'USER_LOGOUT',
        entityType: 'user',
        entityId: userId,
      });
    }

    return successResponse(res, 'Logged out successfully', { loggedOut: true });
  } catch (err) {
    return next(err);
  }
};

export const getMe = async (req, res, next) => {
  try {
    const userId = getUserId(req);
    const [users] = await pool.query(
      `SELECT id, first_name, last_name, email, phone, role, estate_title, title,
              account_status, email_verified_at, created_at
       FROM users
       WHERE id = ?
       LIMIT 1`,
      [userId]
    );

    if (!users.length) {
      throw new AppError('User not found', 404);
    }

    const extras = await loadUserExtras(users[0].id);
    const user = formatUser(users[0], extras.tenantProfile, extras.preferences);
    const routing = await getRoleRoutingMetadata(user.id, user.role);

    return successResponse(res, 'Profile retrieved successfully', {
      user,
      routing,
    });
  } catch (err) {
    return next(err);
  }
};

export const verifyOtp = async (req, res, next) => {
  try {
    const { email, phone, identifier, otp, code } = req.body;
    const targetValue = normalizeIdentifier(identifier || email || phone);
    const otpInput = String(otp || code || '').trim();

    if (!targetValue || !otpInput) {
      throw new AppError('Identifier (email or phone) and 6-digit OTP are required', 400);
    }

    const isEmail = targetValue.includes('@');

    const [users] = await pool.query(
      `SELECT id, first_name, last_name, email, phone, role, estate_title, title,
              account_status, email_verified_at, created_at
       FROM users
       WHERE ${isEmail ? 'LOWER(email) = ?' : 'phone = ?'}
       LIMIT 1`,
      [targetValue]
    );

    if (!users.length) {
      throw new AppError('Account not found', 404);
    }

    const userRow = users[0];

    await verifyOtpRecord({
      identifier: targetValue,
      purpose: 'registration',
      code: otpInput,
      markUsed: true,
    });

    await pool.query(
      `UPDATE users SET email_verified_at = COALESCE(email_verified_at, NOW()) WHERE id = ?`,
      [userRow.id]
    );

    const [updatedUsers] = await pool.query(
      `SELECT id, first_name, last_name, email, phone, role, estate_title, title,
              account_status, email_verified_at, created_at
       FROM users
       WHERE id = ?
       LIMIT 1`,
      [userRow.id]
    );

    const extras = await loadUserExtras(userRow.id);
    const user = formatUser(updatedUsers[0], extras.tenantProfile, extras.preferences);
    const token = signToken(user.id);
    const routing = await getRoleRoutingMetadata(user.id, user.role);

    await writeAuditLog({
      userId: user.id,
      action: 'ACCOUNT_OTP_VERIFIED',
      entityType: 'user',
      entityId: user.id,
    });

    return successResponse(res, 'Account verified successfully', {
      user,
      token,
      routing,
      verified: true,
    });
  } catch (err) {
    return next(err);
  }
};

export const resendOtp = async (req, res, next) => {
  try {
    const { email, phone, identifier } = req.body;
    const targetValue = normalizeIdentifier(identifier || email || phone);

    if (!targetValue) {
      throw new AppError('Email or phone number is required', 400);
    }

    const isEmail = targetValue.includes('@');
    const [users] = await pool.query(
      `SELECT id, email, phone FROM users WHERE ${isEmail ? 'LOWER(email) = ?' : 'phone = ?'} LIMIT 1`,
      [targetValue]
    );

    if (!users.length) {
      throw new AppError('Account not found', 404);
    }

    const userId = users[0].id;
    const { otpCode, expiresAt } = await issueOtp({
      userId,
      identifier: targetValue,
      purpose: 'registration',
    });

    await writeAuditLog({
      userId,
      action: 'REGISTRATION_OTP_RESENT',
      entityType: 'user',
      entityId: userId,
    });

    const responseData = {
      otpExpiresAt: expiresAt.toISOString(),
    };

    if (process.env.NODE_ENV !== 'production') {
      responseData.devOtp = otpCode;
    }

    return successResponse(res, 'Verification OTP resent successfully', responseData);
  } catch (err) {
    return next(err);
  }
};

export const forgotPassword = async (req, res, next) => {
  try {
    const { email, phone, identifier } = req.body;
    const targetValue = normalizeIdentifier(identifier || email || phone);

    if (!targetValue) {
      throw new AppError('Email or phone number is required', 400);
    }

    const isEmail = targetValue.includes('@');
    const [users] = await pool.query(
      `SELECT id, email, phone FROM users WHERE ${isEmail ? 'LOWER(email) = ?' : 'phone = ?'} LIMIT 1`,
      [targetValue]
    );

    const expiresAt = new Date(Date.now() + OTP_TTL_MINUTES * 60 * 1000);
    const responseData = {
      otpExpiresAt: expiresAt.toISOString(),
    };

    if (users.length > 0) {
      const userId = users[0].id;
      const issued = await issueOtp({
        userId,
        identifier: targetValue,
        purpose: 'password_reset',
      });
      responseData.otpExpiresAt = issued.expiresAt.toISOString();

      if (process.env.NODE_ENV !== 'production') {
        responseData.devOtp = issued.otpCode;
      }

      await writeAuditLog({
        userId,
        action: 'PASSWORD_RESET_OTP_SENT',
        entityType: 'user',
        entityId: userId,
      });
    }

    return successResponse(
      res,
      'If an account matches that identifier, a recovery OTP has been sent',
      responseData
    );
  } catch (err) {
    return next(err);
  }
};

export const verifyRecoveryOtp = async (req, res, next) => {
  try {
    const { email, phone, identifier, otp, code } = req.body;
    const targetValue = normalizeIdentifier(identifier || email || phone);
    const otpInput = String(otp || code || '').trim();

    if (!targetValue || !otpInput) {
      throw new AppError('Identifier and recovery OTP are required', 400);
    }

    await verifyOtpRecord({
      identifier: targetValue,
      purpose: 'password_reset',
      code: otpInput,
      markUsed: false,
    });

    return successResponse(res, 'Recovery OTP is valid', {
      verified: true,
    });
  } catch (err) {
    return next(err);
  }
};

export const resetPassword = async (req, res, next) => {
  const connection = await pool.getConnection();

  try {
    const {
      email,
      phone,
      identifier,
      otp,
      code,
      newPassword,
      password,
      confirmPassword,
    } = req.body;

    const targetValue = normalizeIdentifier(identifier || email || phone);
    const otpInput = String(otp || code || '').trim();
    const nextPassword = String(newPassword || password || '');

    if (!targetValue || !otpInput || !nextPassword) {
      throw new AppError('Identifier, OTP, and new password are required', 400);
    }

    if (nextPassword.length < 8) {
      throw new AppError('New password must be at least 8 characters', 400);
    }

    if (confirmPassword !== undefined && String(confirmPassword) !== nextPassword) {
      throw new AppError('Passwords do not match', 400);
    }

    const isEmail = targetValue.includes('@');

    await connection.beginTransaction();

    const [users] = await connection.query(
      `SELECT id FROM users WHERE ${isEmail ? 'LOWER(email) = ?' : 'phone = ?'} LIMIT 1`,
      [targetValue]
    );

    if (!users.length) {
      throw new AppError('Invalid or expired recovery OTP', 400);
    }

    const userId = users[0].id;

    await verifyOtpRecord({
      identifier: targetValue,
      purpose: 'password_reset',
      code: otpInput,
      markUsed: true,
      db: connection,
    });

    const passwordHash = await bcrypt.hash(nextPassword, 12);

    await connection.query(`UPDATE users SET password_hash = ? WHERE id = ?`, [
      passwordHash,
      userId,
    ]);

    await writeAuditLog({
      userId,
      action: 'PASSWORD_RESET_COMPLETED',
      entityType: 'user',
      entityId: userId,
      db: connection,
    });

    await connection.commit();

    return successResponse(res, 'Password changed successfully');
  } catch (err) {
    await connection.rollback();
    return next(err);
  } finally {
    connection.release();
  }
};

export const updateProfile = async (req, res, next) => {
  const connection = await pool.getConnection();

  try {
    const userId = getUserId(req);
    const [existingRows] = await connection.query(
      `SELECT id, first_name, last_name, email, phone, role, estate_title, title,
              account_status, email_verified_at, created_at
       FROM users
       WHERE id = ?
       LIMIT 1`,
      [userId]
    );

    if (!existingRows.length) {
      throw new AppError('User not found', 404);
    }

    const current = existingRows[0];
    const parsedNames = parseNameFields(req.body);
    const nextFirstName =
      parsedNames.firstName || req.body.firstName || req.body.first_name
        ? parsedNames.firstName || String(req.body.firstName ?? req.body.first_name).trim()
        : current.first_name;
    const nextLastName =
      req.body.lastName !== undefined ||
      req.body.last_name !== undefined ||
      req.body.fullName !== undefined ||
      req.body.full_name !== undefined
        ? parsedNames.lastName
        : current.last_name;

    const nextEmail =
      req.body.email !== undefined
        ? req.body.email
          ? String(req.body.email).trim().toLowerCase()
          : null
        : current.email;
    const nextPhone =
      req.body.phone !== undefined
        ? req.body.phone
          ? String(req.body.phone).trim()
          : null
        : current.phone;
    const nextEstateTitle =
      req.body.estateTitle !== undefined || req.body.estate_title !== undefined
        ? (req.body.estateTitle ?? req.body.estate_title)
          ? String(req.body.estateTitle ?? req.body.estate_title).trim()
          : null
        : current.estate_title;
    const nextTitle =
      req.body.title !== undefined
        ? req.body.title
          ? String(req.body.title).trim()
          : null
        : current.title;

    if (!nextFirstName) {
      throw new AppError('firstName cannot be empty', 400);
    }

    if (!nextEmail && !nextPhone) {
      throw new AppError('Either email or phone must remain set', 400);
    }

    await connection.beginTransaction();

    await connection.query(
      `UPDATE users
       SET first_name = ?,
           last_name = ?,
           email = ?,
           phone = ?,
           estate_title = ?,
           title = ?
       WHERE id = ?`,
      [
        nextFirstName,
        nextLastName,
        nextEmail,
        nextPhone,
        nextEstateTitle,
        nextTitle,
        userId,
      ]
    );

    const ninRaw = req.body.nin ?? req.body.nin_last4 ?? req.body.ninLast4;
    const nextOfKinName =
      req.body.nextOfKinName ?? req.body.next_of_kin_name;
    const nextOfKinPhone =
      req.body.nextOfKinPhone ?? req.body.next_of_kin_phone;
    const nextOfKinRelationship =
      req.body.nextOfKinRelationship ?? req.body.next_of_kin_relationship;
    const emergencyContactName =
      req.body.emergencyContactName ?? req.body.emergency_contact_name;
    const emergencyContactPhone =
      req.body.emergencyContactPhone ?? req.body.emergency_contact_phone;

    const hasProfileFields = [
      ninRaw,
      nextOfKinName,
      nextOfKinPhone,
      nextOfKinRelationship,
      emergencyContactName,
      emergencyContactPhone,
    ].some((v) => v !== undefined);

    if (hasProfileFields) {
      const [[existingProfile]] = await connection.query(
        `SELECT * FROM tenant_profiles WHERE user_id = ? LIMIT 1`,
        [userId]
      );

      let resolvedNinLast4 = existingProfile?.nin_last4 ?? null;
      let resolvedKycStatus = existingProfile?.kyc_status ?? 'unverified';

      if (ninRaw !== undefined) {
        const digits = String(ninRaw || '').replace(/\D/g, '');
        if (digits.length > 0) {
          if (digits.length < 4) {
            throw new AppError('NIN must contain at least 4 digits', 400);
          }
          resolvedNinLast4 = digits.slice(-4);
          if (resolvedKycStatus === 'unverified') {
            resolvedKycStatus = 'pending';
          }
        } else {
          resolvedNinLast4 = null;
        }
      }

      await connection.query(
        `INSERT INTO tenant_profiles (
           user_id,
           nin_last4,
           kyc_status,
           next_of_kin_name,
           next_of_kin_phone,
           next_of_kin_relationship,
           emergency_contact_name,
           emergency_contact_phone
         )
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         ON DUPLICATE KEY UPDATE
           nin_last4 = VALUES(nin_last4),
           kyc_status = VALUES(kyc_status),
           next_of_kin_name = VALUES(next_of_kin_name),
           next_of_kin_phone = VALUES(next_of_kin_phone),
           next_of_kin_relationship = VALUES(next_of_kin_relationship),
           emergency_contact_name = VALUES(emergency_contact_name),
           emergency_contact_phone = VALUES(emergency_contact_phone)`,
        [
          userId,
          resolvedNinLast4,
          resolvedKycStatus,
          nextOfKinName !== undefined ? nextOfKinName : existingProfile?.next_of_kin_name ?? null,
          nextOfKinPhone !== undefined ? nextOfKinPhone : existingProfile?.next_of_kin_phone ?? null,
          nextOfKinRelationship !== undefined
            ? nextOfKinRelationship
            : existingProfile?.next_of_kin_relationship ?? null,
          emergencyContactName !== undefined
            ? emergencyContactName
            : existingProfile?.emergency_contact_name ?? null,
          emergencyContactPhone !== undefined
            ? emergencyContactPhone
            : existingProfile?.emergency_contact_phone ?? null,
        ]
      );
    }

    await connection.commit();

    const [updatedRows] = await pool.query(
      `SELECT id, first_name, last_name, email, phone, role, estate_title, title,
              account_status, email_verified_at, created_at
       FROM users
       WHERE id = ?
       LIMIT 1`,
      [userId]
    );

    const extras = await loadUserExtras(userId);
    const user = formatUser(updatedRows[0], extras.tenantProfile, extras.preferences);

    await writeAuditLog({
      userId,
      action: 'USER_PROFILE_UPDATED',
      entityType: 'user',
      entityId: userId,
    });

    return successResponse(res, 'Profile updated successfully', { user });
  } catch (err) {
    await connection.rollback();
    return next(err);
  } finally {
    connection.release();
  }
};

export const updatePassword = async (req, res, next) => {
  try {
    const userId = getUserId(req);
    const currentPassword = String(
      req.body.currentPassword ?? req.body.current_password ?? ''
    );
    const nextPassword = String(
      req.body.newPassword ?? req.body.new_password ?? req.body.password ?? ''
    );
    const confirmPassword =
      req.body.confirmPassword ?? req.body.confirm_password;

    if (!currentPassword || !nextPassword) {
      throw new AppError('Current password and new password are required', 400);
    }

    if (nextPassword.length < 8) {
      throw new AppError('New password must be at least 8 characters', 400);
    }

    if (confirmPassword !== undefined && String(confirmPassword) !== nextPassword) {
      throw new AppError('Passwords do not match', 400);
    }

    const [users] = await pool.query(
      `SELECT id, password_hash FROM users WHERE id = ? LIMIT 1`,
      [userId]
    );

    if (!users.length) {
      throw new AppError('User not found', 404);
    }

    const matches = await bcrypt.compare(currentPassword, users[0].password_hash);
    if (!matches) {
      throw new AppError('Current password is incorrect', 401);
    }

    const passwordHash = await bcrypt.hash(nextPassword, 12);
    await pool.query(`UPDATE users SET password_hash = ? WHERE id = ?`, [
      passwordHash,
      userId,
    ]);

    await writeAuditLog({
      userId,
      action: 'PASSWORD_CHANGED',
      entityType: 'user',
      entityId: userId,
    });

    return successResponse(res, 'Password updated successfully');
  } catch (err) {
    return next(err);
  }
};

export const updatePreferences = async (req, res, next) => {
  try {
    const userId = getUserId(req);

    const [[existing]] = await pool.query(
      `SELECT biometric_enabled, push_notifications, email_notifications, sms_notifications
       FROM user_preferences
       WHERE user_id = ?
       LIMIT 1`,
      [userId]
    );

    const rawBiometric =
      req.body.biometricEnabled ?? req.body.biometric_enabled;
    const rawPush =
      req.body.pushNotifications ?? req.body.push_notifications;
    const rawEmail =
      req.body.emailNotifications ?? req.body.email_notifications;
    const rawSms =
      req.body.smsNotifications ?? req.body.sms_notifications;

    const biometricEnabled =
      rawBiometric !== undefined
        ? Number(Boolean(rawBiometric))
        : Number(Boolean(existing?.biometric_enabled ?? 0));
    const pushNotifications =
      rawPush !== undefined
        ? Number(Boolean(rawPush))
        : Number(Boolean(existing?.push_notifications ?? 1));
    const emailNotifications =
      rawEmail !== undefined
        ? Number(Boolean(rawEmail))
        : Number(Boolean(existing?.email_notifications ?? 1));
    const smsNotifications =
      rawSms !== undefined
        ? Number(Boolean(rawSms))
        : Number(Boolean(existing?.sms_notifications ?? 1));

    await pool.query(
      `INSERT INTO user_preferences (
         user_id,
         biometric_enabled,
         push_notifications,
         email_notifications,
         sms_notifications
       )
       VALUES (?, ?, ?, ?, ?)
       ON DUPLICATE KEY UPDATE
         biometric_enabled = VALUES(biometric_enabled),
         push_notifications = VALUES(push_notifications),
         email_notifications = VALUES(email_notifications),
         sms_notifications = VALUES(sms_notifications)`,
      [userId, biometricEnabled, pushNotifications, emailNotifications, smsNotifications]
    );

    await writeAuditLog({
      userId,
      action: 'USER_PREFERENCES_UPDATED',
      entityType: 'user',
      entityId: userId,
    });

    return successResponse(res, 'Preferences updated successfully', {
      preferences: {
        biometricEnabled: Boolean(biometricEnabled),
        pushNotifications: Boolean(pushNotifications),
        emailNotifications: Boolean(emailNotifications),
        smsNotifications: Boolean(smsNotifications),
      },
    });
  } catch (err) {
    return next(err);
  }
};