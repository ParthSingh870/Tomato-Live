import type { PaymentWebhookResponse } from './payment.schemas.js';
import type { PaymentTxResult } from './payment.repository.js';

export function mapPaymentSuccessResponse(
  result: Extract<PaymentTxResult, { action: 'SUCCEEDED' }>,
): PaymentWebhookResponse {
  return {
    received: true,
    order_id: result.orderId,
    payment_status: 'SUCCEEDED',
    ...(result.refundStatus === 'REQUIRED' ? { refund_status: 'REQUIRED' as const } : {}),
  };
}
