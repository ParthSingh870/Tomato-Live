import express, { type Express } from 'express';
import helmet from 'helmet';
import type { Logger } from 'pino';
import { env } from './config/env.js';
import { logger as defaultLogger } from './config/logger.js';
import { createOpenApiRouter } from './infrastructure/openapi/openapi.routes.js';
import type { AuthenticateOptions } from './middleware/authenticate.js';
import { createErrorHandler } from './middleware/error-handler.js';
import { notFoundMiddleware } from './middleware/not-found.js';
import { requestIdMiddleware } from './middleware/request-id.js';
import { createRequestLogger } from './middleware/request-logger.js';
import { createAuthRouter } from './modules/auth/auth.routes.js';
import type { EvaluationControllerOptions } from './modules/evaluation/evaluation.controller.js';
import { createEvaluationRouter } from './modules/evaluation/evaluation.routes.js';
import { createHealthRouter } from './modules/health/health.routes.js';
import type { ReadinessDependencies } from './modules/health/readiness.service.js';
import { createOrderRouter, type OrderRouterOptions } from './modules/orders/order.routes.js';
import type { PaymentControllerOptions } from './modules/payments/payment.controller.js';
import { createPaymentRouter } from './modules/payments/payment.routes.js';
import type { RestaurantControllerOptions } from './modules/restaurants/restaurant.controller.js';
import { createRestaurantRouter } from './modules/restaurants/restaurant.routes.js';
import { createRiderRouter, type RiderRouterOptions } from './modules/riders/rider.routes.js';
import {
  createAdminRouter,
  createSupportRouter,
  type SupportRouterOptions,
} from './modules/support/support.routes.js';

export interface CreateAppOptions {
  logger?: Logger;
  isProduction?: boolean;
  jsonLimit?: string;
  readinessDependencies?: ReadinessDependencies;
  authOptions?: AuthenticateOptions;
  evalOptions?: EvaluationControllerOptions;
  restaurantOptions?: RestaurantControllerOptions;
  orderOptions?: Omit<OrderRouterOptions, 'authOptions'>;
  paymentOptions?: PaymentControllerOptions;
  riderOptions?: Omit<RiderRouterOptions, 'authOptions'>;
  supportOptions?: Omit<SupportRouterOptions, 'authOptions'>;
  registerTestRoutes?: (app: Express) => void;
}

export function createApp(options: CreateAppOptions = {}): Express {
  const app = express();
  const appLogger = options.logger ?? defaultLogger;
  const isProduction = options.isProduction ?? env.NODE_ENV === 'production';
  const jsonLimit = options.jsonLimit ?? '100kb';

  app.disable('x-powered-by');

  app.use(requestIdMiddleware);
  app.use(createRequestLogger(appLogger));
  app.use(helmet());

  // Route-specific raw body parser for future signed payment webhooks,
  // mounted before the global JSON parser so unrelated routes do not retain raw bodies
  // and exact request bytes are preserved regardless of Content-Type.
  app.post(
    '/api/payments/webhook',
    express.raw({ type: () => true, limit: '64kb', inflate: false }),
  );

  app.use(express.json({ limit: jsonLimit }));

  app.use('/', createHealthRouter(options.readinessDependencies));
  app.use('/', createOpenApiRouter());
  app.use('/api/auth', createAuthRouter(options.authOptions));
  app.use('/api/eval', createEvaluationRouter(options.evalOptions));
  app.use(
    '/api/restaurants',
    createRestaurantRouter({
      ...(options.authOptions ? { authOptions: options.authOptions } : {}),
      ...options.restaurantOptions,
    }),
  );
  app.use(
    '/api/orders',
    createOrderRouter({
      ...(options.authOptions ? { authOptions: options.authOptions } : {}),
      ...options.orderOptions,
    }),
  );
  app.use('/api/payments', createPaymentRouter(options.paymentOptions));
  app.use(
    '/api/riders',
    createRiderRouter({
      ...(options.authOptions ? { authOptions: options.authOptions } : {}),
      ...options.riderOptions,
    }),
  );
  app.use(
    '/api/support',
    createSupportRouter({
      ...(options.authOptions ? { authOptions: options.authOptions } : {}),
      ...options.supportOptions,
    }),
  );
  app.use(
    '/api/admin',
    createAdminRouter({
      ...(options.authOptions ? { authOptions: options.authOptions } : {}),
      ...options.supportOptions,
    }),
  );

  if (options.registerTestRoutes) {
    options.registerTestRoutes(app);
  }

  app.use(notFoundMiddleware);
  app.use(createErrorHandler({ isProduction, logger: appLogger }));

  return app;
}
