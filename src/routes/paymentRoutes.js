import { Router } from 'express';
import { protect } from '../middleware/authMiddleware.js';
import {
  listSettlementAccounts,
  createSettlementAccount,
  updateSettlementAccount,
  recordPayment,
  initiateCheckout,
  verifyCheckout,
  verifyPaymentById,
  listPayments,
  getReceiptById,
  getDashboardSummary,
  getDashboardAnalytics,
} from '../controllers/paymentController.js';

const router = Router();

router.use(protect);

// Settlement Accounts (NUBAN)
router.get('/settlement-accounts', listSettlementAccounts);
router.post('/settlement-accounts', createSettlementAccount);
router.patch('/settlement-accounts', updateSettlementAccount);
router.patch('/settlement-accounts/:id', updateSettlementAccount);

// Payments & Mobile Checkout
router.post('/payments/record', recordPayment);
router.post('/payments/checkout/initiate', initiateCheckout);
router.post('/payments/checkout/verify', verifyCheckout);
router.patch('/payments/:id/verify', verifyPaymentById);
router.get('/payments', listPayments);

// Receipts
router.get('/receipts/:id', getReceiptById);

// Dashboard Summary & Analytics
router.get('/dashboard/summary', getDashboardSummary);
router.get('/dashboard/analytics', getDashboardAnalytics);

export default router;