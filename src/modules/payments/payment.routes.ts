import { Router } from 'express';
import {
  createPostPaymentWebhookHandler,
  type PaymentControllerOptions,
} from './payment.controller.js';

export function createPaymentRouter(options: PaymentControllerOptions = {}): Router {
  const router = Router();
  router.post('/webhook', createPostPaymentWebhookHandler(options));
  return router;
}
