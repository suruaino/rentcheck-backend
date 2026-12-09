import express from 'express';
import cors from 'cors';
import helmet from 'helmet';

import { corsOrigins } from './utils/corsOrigins.js';
import { logger } from './middleware/logger.js';
import { notFound } from './middleware/notFound.js';
import { errorHandler } from './middleware/errorHandler.js';
import authRoutes from './routes/authRoutes.js';
import propertyRoutes from './routes/propertyRoutes.js';
import invitationRoutes from './routes/invitationRoutes.js';
import managementRoutes from './routes/managementRoutes.js';
import tenancyRoutes from './routes/tenancyRoutes.js';
import paymentRoutes from './routes/paymentRoutes.js';
import maintenanceRoutes from './routes/maintenanceRoutes.js';
import noticeRoutes from './routes/noticeRoutes.js';
import notificationRoutes from './routes/notificationRoutes.js';
import conversationRoutes from './routes/conversationRoutes.js';
import reminderRoutes from './routes/reminderRoutes.js';
import { initScheduler } from './jobs/scheduler.js';

const app = express();

// Add security-related HTTP headers
app.use(helmet());

// Allow requests from the configured frontends (CLIENT_URLS list,
// falling back to the single CLIENT_URL var).
app.use(
  cors({
    origin: corsOrigins(),
  }),
);

// 1. Read JSON bodies into req.body (this has to come before the routes)
app.use(express.json());

// 2. Log every request so we can see what is happening and how long it takes for our endpoint to be called (this has to come before the routes as well)
app.use(logger);

// 3. Health check endpoint is just to check that our server is running. It is not a route that is part of the API, so it is not in the routes folder.
app.get('/api/health', (req, res) => {
  res.json({ status: 'ok', time: new Date().toISOString() });
});

// 4. API routes
app.use('/api/auth', authRoutes);
app.use('/api/properties', propertyRoutes);
app.use('/api/invitations', invitationRoutes);
app.use('/api/tenancies', tenancyRoutes);
app.use('/api', paymentRoutes);
app.use('/api', managementRoutes);

// Stage 5: flat feature routes (mounted after the /api catch-alls above
// so none of them can shadow these paths).
app.use('/api/maintenance', maintenanceRoutes);
app.use('/api/notices', noticeRoutes);
app.use('/api/notifications', notificationRoutes);
app.use('/api/conversations', conversationRoutes);
app.use('/api/reminders', reminderRoutes);

// Stage 5: daily reminder/overdue/renewal jobs (idempotent; honours
// CRON_ENABLED=false). Tasks are unref'd, so importing app.js in a
// script or test never pins the event loop.
initScheduler();

// 5. No route matched (must come after all routes)
app.use(notFound);

// 6. Catch all errors (must be last)
app.use(errorHandler);

export default app;
