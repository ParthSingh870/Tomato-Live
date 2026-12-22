import { z } from 'zod';

export const orderIdParamSchema = z.object({
  id: z.uuid('Invalid order ID').transform((v) => v.toLowerCase()),
});

export const orderItemInputSchema = z
  .object({
    menu_item_id: z.uuid('Invalid menu item ID').transform((v) => v.toLowerCase()),
    quantity: z.number().int().min(1).max(50),
  })
  .strict();

export const coordinatesSchema = z
  .object({
    lat: z.number().min(-90).max(90),
    lng: z.number().min(-180).max(180),
  })
  .strict();

export const createOrderBodySchema = z
  .object({
    restaurant_id: z.uuid('Invalid restaurant ID').transform((v) => v.toLowerCase()),
    items: z.array(orderItemInputSchema).min(1).max(50),
    delivery_location: coordinatesSchema.optional(),
  })
  .strict();

export const orderStatusEnum = z.enum([
  'PLACED',
  'ACCEPTED',
  'READY',
  'PICKED_UP',
  'DELIVERED',
  'CANCELLED',
]);

export const updateOrderStatusBodySchema = z
  .object({
    status: orderStatusEnum,
    reason: z.string().trim().min(1).max(200).optional(),
  })
  .strict();

export const orderItemResponseSchema = z.object({
  menu_item_id: z.uuid().nullable(),
  name: z.string(),
  unit_price: z.number(),
  quantity: z.number().int(),
});

export const orderResponseSchema = z.object({
  id: z.uuid(),
  status: orderStatusEnum,
  total: z.number(),
  restaurant_id: z.uuid(),
  customer_id: z.uuid(),
  payment_status: z.enum(['PENDING', 'SUCCEEDED']),
  refund_status: z.enum(['NONE', 'REQUIRED']),
  pickup_location: coordinatesSchema,
  delivery_location: coordinatesSchema,
  items: z.array(orderItemResponseSchema),
  rider_id: z.uuid().nullable(),
  cancel_reason: z.string().nullable(),
  cancelled_by_role: z.enum(['CUSTOMER', 'RESTAURANT', 'RIDER', 'ADMIN']).nullable(),
  created_at: z.iso.datetime(),
  accepted_at: z.iso.datetime().nullable(),
  ready_at: z.iso.datetime().nullable(),
  picked_up_at: z.iso.datetime().nullable(),
  delivered_at: z.iso.datetime().nullable(),
  cancelled_at: z.iso.datetime().nullable(),
});

export type CreateOrderInput = z.infer<typeof createOrderBodySchema>;
export type UpdateOrderStatusInput = z.infer<typeof updateOrderStatusBodySchema>;
export type OrderResponse = z.infer<typeof orderResponseSchema>;
