import { getPrismaClient } from '../../infrastructure/database/prisma.js';
import type { PrismaClient } from '../../generated/prisma/client.js';
import { AppError } from '../../shared/errors/app-error.js';
import { paiseToRupees } from '../../shared/money/money.js';
import type { AuthenticatedPrincipal } from '../../shared/types/auth.js';
import type { RestaurantMenuResponse } from './restaurant.schemas.js';

export interface RestaurantServiceOptions {
  prisma?: PrismaClient;
}

export class RestaurantService {
  private readonly prisma?: PrismaClient | undefined;

  constructor(options: RestaurantServiceOptions = {}) {
    this.prisma = options.prisma;
  }

  private getDb(): PrismaClient {
    return this.prisma ?? getPrismaClient();
  }

  public async getMenu(
    restaurantId: string,
    actor: AuthenticatedPrincipal,
  ): Promise<RestaurantMenuResponse> {
    const normalizedRestaurantId = restaurantId.toLowerCase();
    if (actor.role === 'RESTAURANT' && actor.id.toLowerCase() !== normalizedRestaurantId) {
      throw new AppError({
        statusCode: 403,
        code: 'FORBIDDEN',
        message: 'Restaurants may only view their own menu',
      });
    }

    const db = this.getDb();
    const restaurant = await db.restaurant.findUnique({
      where: { id: restaurantId },
      select: { id: true },
    });

    if (!restaurant) {
      throw new AppError({
        statusCode: 404,
        code: 'RESTAURANT_NOT_FOUND',
        message: 'Restaurant not found',
      });
    }

    const items = await db.menuItem.findMany({
      where: {
        restaurantId,
        isAvailable: true,
      },
      orderBy: [{ name: 'asc' }],
      select: {
        id: true,
        name: true,
        pricePaise: true,
      },
    });

    return {
      restaurant_id: restaurant.id,
      items: items.map((item) => ({
        id: item.id,
        name: item.name,
        price: paiseToRupees(item.pricePaise),
      })),
    };
  }
}

export const restaurantService = new RestaurantService();
