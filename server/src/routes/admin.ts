// The admin side of the API, one file per topic (routes/admin/). Each route checks its own permission.
import type { FastifyInstance } from 'fastify';
import { userRoutes } from './admin/users.js';
import { accessLevelRoutes } from './admin/accessLevels.js';
import { removalRoutes } from './admin/removal.js';
import { tagRoutes } from './admin/tags.js';
import { departmentRoutes } from './admin/departments.js';
import { trainingItemRoutes } from './admin/trainingItems.js';
import { validityRuleRoutes } from './admin/validityRules.js';
import { settingsRoutes } from './admin/settings.js';
import { reminderRoutes } from './admin/reminders.js';
import { auditLogRoutes } from './admin/auditLog.js';
import { storageRoutes } from './admin/storage.js';

export async function adminRoutes(app: FastifyInstance) {
  for (const routes of [userRoutes, accessLevelRoutes, removalRoutes, tagRoutes, departmentRoutes, trainingItemRoutes, validityRuleRoutes, settingsRoutes, reminderRoutes, auditLogRoutes, storageRoutes]) await app.register(routes);
}
