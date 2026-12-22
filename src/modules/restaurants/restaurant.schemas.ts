import { z } from 'zod';

export const restaurantIdParamSchema = z.object({
  id: z.uuid('Invalid restaurant ID').transform((v) => v.toLowerCase()),
});

export const menuItemPublicSchema = z.object({
  id: z.uuid(),
  name: z.string(),
  price: z.number(),
});

export const restaurantMenuResponseSchema = z.object({
  restaurant_id: z.uuid(),
  items: z.array(menuItemPublicSchema),
});

export type RestaurantMenuResponse = z.infer<typeof restaurantMenuResponseSchema>;
