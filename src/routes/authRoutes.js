import express from 'express';
import {
  register,
  login,
  logout,
  getMe,
  verifyOtp,
  resendOtp,
  forgotPassword,
  verifyRecoveryOtp,
  resetPassword,
  updateProfile,
  updatePassword,
  updatePreferences,
} from '../controllers/authController.js';
import { protect } from '../middleware/authMiddleware.js';
import { checkRole } from '../middleware/roleMiddleware.js';
import { successResponse } from '../utils/response.js';

const router = express.Router();

// Auth & OTP flows
router.post('/register', register);
router.post('/login', login);
router.post('/logout', protect, logout);
router.get('/me', protect, getMe);
router.post('/verify-otp', verifyOtp);
router.post('/resend-otp', resendOtp);
router.post('/forgot-password', forgotPassword);
router.post('/verify-recovery-otp', verifyRecoveryOtp);
router.post('/reset-password', resetPassword);

// Profile, password & preferences
router.patch('/users/me', protect, updateProfile);
router.patch('/users/me/password', protect, updatePassword);
router.patch('/users/me/preferences', protect, updatePreferences);

router.get('/landlord-only', protect, checkRole('landlord'), (req, res) => {
  return successResponse(res, 'Welcome, landlord!', { role: 'landlord' });
});

export default router;