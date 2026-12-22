import type { NextFunction, Request, Response } from 'express';
import { AppError } from '../../shared/errors/app-error.js';
import {
  createOrderBodySchema,
  orderIdParamSchema,
  updateOrderStatusBodySchema,
} from './order.schemas.js';
import { orderService, type OrderService } from './order.service.js';
import { validateIdempotencyKeyHeader } from './order-idempotency.js';

export interface OrderControllerOptions {
  orderService?: OrderService;
}

export function createPostOrderHandler(options: OrderControllerOptions = {}) {
  const service = options.orderService ?? orderService;

  return async function postOrderHandler(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    if (!req.user) {
      next(
        new AppError({
          statusCode: 401,
          code: 'UNAUTHORIZED',
          message: 'Authentication required',
        }),
      );
      return;
    }

    try {
      const idempotencyKey = validateIdempotencyKeyHeader(
        req.rawHeaders,
        req.header('idempotency-key'),
      );

      const parsedBody = createOrderBodySchema.safeParse(req.body);
      if (!parsedBody.success) {
        next(
          new AppError({
            statusCode: 400,
            code: 'VALIDATION_ERROR',
            message: 'Invalid order creation payload',
            details: parsedBody.error.issues,
          }),
        );
        return;
      }

      const result = await service.createOrder(parsedBody.data, idempotencyKey, req.user);
      res.status(result.created ? 201 : 200).json(result.order);
    } catch (err) {
      next(err);
    }
  };
}

export function createGetOrderHandler(options: OrderControllerOptions = {}) {
  const service = options.orderService ?? orderService;

  return async function getOrderHandler(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    if (!req.user) {
      next(
        new AppError({
          statusCode: 401,
          code: 'UNAUTHORIZED',
          message: 'Authentication required',
        }),
      );
      return;
    }

    const parsedParams = orderIdParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      next(
        new AppError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          message: 'Invalid order ID',
          details: parsedParams.error.issues,
        }),
      );
      return;
    }

    try {
      const order = await service.getOrder(parsedParams.data.id, req.user);
      res.status(200).json(order);
    } catch (err) {
      next(err);
    }
  };
}

export function createPostOrderStatusHandler(options: OrderControllerOptions = {}) {
  const service = options.orderService ?? orderService;

  return async function postOrderStatusHandler(
    req: Request,
    res: Response,
    next: NextFunction,
  ): Promise<void> {
    if (!req.user) {
      next(
        new AppError({
          statusCode: 401,
          code: 'UNAUTHORIZED',
          message: 'Authentication required',
        }),
      );
      return;
    }

    const parsedParams = orderIdParamSchema.safeParse(req.params);
    if (!parsedParams.success) {
      next(
        new AppError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          message: 'Invalid order ID',
          details: parsedParams.error.issues,
        }),
      );
      return;
    }

    const parsedBody = updateOrderStatusBodySchema.safeParse(req.body);
    if (!parsedBody.success) {
      next(
        new AppError({
          statusCode: 400,
          code: 'VALIDATION_ERROR',
          message: 'Invalid status update payload',
          details: parsedBody.error.issues,
        }),
      );
      return;
    }

    try {
      const order = await service.updateOrderStatus(
        parsedParams.data.id,
        parsedBody.data,
        req.user,
      );
      res.status(200).json(order);
    } catch (err) {
      next(err);
    }
  };
}
