import { z } from 'zod';
import {
  authUserResponseSchema,
  loginBodySchema,
  loginResponseSchema,
} from '../../modules/auth/auth.schemas.js';
import {
  evalActorsBodySchema,
  evalActorsResponseSchema,
} from '../../modules/evaluation/evaluation.schemas.js';
import {
  orderResponseSchema,
  updateOrderStatusBodySchema,
} from '../../modules/orders/order.schemas.js';
import { createOrderCompatBodySchema } from '../../modules/orders/order-input.js';
import {
  paymentWebhookBodySchema,
  paymentWebhookResponseSchema,
} from '../../modules/payments/payment.schemas.js';
import { restaurantMenuResponseSchema } from '../../modules/restaurants/restaurant.schemas.js';
import {
  acceptOfferBodySchema,
  acceptOfferResponseSchema,
  riderPendingOffersResponseSchema,
} from '../../modules/riders/rider-offer.schemas.js';
import {
  riderLocationResponseSchema,
  updateRiderLocationBodySchema,
} from '../../modules/riders/rider.schemas.js';
import {
  adminDelaysResponseSchema,
  supportAskRequestSchema,
  supportAskResponseSchema,
} from '../../modules/support/support.schemas.js';

function zodToOpenApiSchema(
  schema: z.ZodType,
  io: 'input' | 'output' = 'output',
): Record<string, unknown> {
  const jsonSchema = z.toJSONSchema(schema, {
    target: 'openapi-3.0',
    io,
  }) as Record<string, unknown>;
  delete jsonSchema['$schema'];
  return jsonSchema;
}

const errorResponseSchema = {
  type: 'object',
  required: ['error'],
  properties: {
    error: {
      type: 'object',
      required: ['code', 'message', 'request_id'],
      properties: {
        code: { type: 'string', example: 'UNAUTHORIZED' },
        message: { type: 'string', example: 'Authentication required' },
        request_id: { type: 'string', format: 'uuid' },
        details: {},
      },
    },
  },
};

export function buildOpenApiDocument(): Record<string, unknown> {
  return {
    openapi: '3.0.3',
    info: {
      title: 'Tomato Live API',
      version: '0.1.0',
      description:
        'Competition-grade food delivery backend for AccioJob India AI Open 2026 Round 2. Documents implemented endpoints only.',
    },
    servers: [{ url: '/', description: 'Current API host' }],
    components: {
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          bearerFormat: 'JWT',
          description: 'HS256 JWT obtained from POST /api/auth/login or POST /api/eval/actors.',
        },
      },
      schemas: {
        ErrorResponse: errorResponseSchema,
        RiderPendingOffersResponse: zodToOpenApiSchema(riderPendingOffersResponseSchema, 'output'),
        AcceptOfferRequest: zodToOpenApiSchema(acceptOfferBodySchema, 'input'),
        AcceptOfferResponse: zodToOpenApiSchema(acceptOfferResponseSchema, 'output'),
        LoginRequest: zodToOpenApiSchema(loginBodySchema, 'input'),
        LoginResponse: zodToOpenApiSchema(loginResponseSchema, 'output'),
        AuthUser: zodToOpenApiSchema(authUserResponseSchema, 'output'),
        EvalActorsRequest: {
          ...zodToOpenApiSchema(evalActorsBodySchema, 'input'),
          description:
            'Harmless unknown metadata is stripped. Explicitly protected identity/privilege fields (admins, admin, isAdmin, role, roles, passwordHash, isEval, permissions) are rejected with 400 VALIDATION_ERROR.',
        },
        EvalActorsResponse: zodToOpenApiSchema(evalActorsResponseSchema, 'output'),
        RestaurantMenuResponse: zodToOpenApiSchema(restaurantMenuResponseSchema, 'output'),
        CreateOrderRequest: {
          ...zodToOpenApiSchema(createOrderCompatBodySchema, 'input'),
          description:
            'Canonical fields: restaurant_id, items[{ menu_item_id, quantity }], delivery_location. Compatibility aliases: restaurantId, menuItemId/item_id/id, name (case-insensitive within restaurant), qty (defaults to 1), deliveryLocation/dropoff/drop_location/delivery. Server-side DB pricing is always authoritative; optional client price/total fields are ignored for pricing and protected status/identity fields are rejected.',
        },
        UpdateOrderStatusRequest: zodToOpenApiSchema(updateOrderStatusBodySchema, 'input'),
        OrderResponse: zodToOpenApiSchema(orderResponseSchema, 'output'),
        SupportAskRequest: zodToOpenApiSchema(supportAskRequestSchema, 'input'),
        SupportAskResponse: zodToOpenApiSchema(supportAskResponseSchema, 'output'),
        AdminDelaysResponse: zodToOpenApiSchema(adminDelaysResponseSchema, 'output'),
        PaymentWebhookRequest: zodToOpenApiSchema(paymentWebhookBodySchema, 'input'),
        PaymentWebhookResponse: zodToOpenApiSchema(paymentWebhookResponseSchema, 'output'),
        RiderLocationRequest: {
          ...zodToOpenApiSchema(updateRiderLocationBodySchema, 'input'),
          allOf: [
            { anyOf: [{ required: ['lat'] }, { required: ['latitude'] }] },
            { anyOf: [{ required: ['lng'] }, { required: ['longitude'] }] },
          ],
          description:
            'Requires one latitude field (lat or latitude) in [-85.05112878, 85.05112878] and one longitude field (lng or longitude) in [-180, 180]. Conflicting aliases are rejected with 400 VALIDATION_ERROR. Requires RIDER self authentication (403 FORBIDDEN otherwise). Riders silent for >= 60s become offline; Redis unavailability returns 503 LOCATION_SERVICE_UNAVAILABLE.',
        },
        RiderLocationResponse: zodToOpenApiSchema(riderLocationResponseSchema, 'output'),
      },
      responses: {
        UnauthorizedError: {
          description: 'Authentication missing or invalid',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorResponse' },
              example: {
                error: {
                  code: 'UNAUTHORIZED',
                  message: 'Authentication required',
                  request_id: '00000000-0000-4000-8000-000000000000',
                },
              },
            },
          },
        },
        ForbiddenError: {
          description: 'Authenticated but insufficient permission',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorResponse' },
              example: {
                error: {
                  code: 'FORBIDDEN',
                  message: 'Insufficient permissions',
                  request_id: '00000000-0000-4000-8000-000000000000',
                },
              },
            },
          },
        },
        ValidationError: {
          description: 'Request payload validation failed',
          content: {
            'application/json': {
              schema: { $ref: '#/components/schemas/ErrorResponse' },
              example: {
                error: {
                  code: 'VALIDATION_ERROR',
                  message: 'Invalid request body',
                  request_id: '00000000-0000-4000-8000-000000000000',
                },
              },
            },
          },
        },
      },
    },
    paths: {
      '/': {
        get: {
          tags: ['System'],
          summary: 'Service metadata',
          responses: {
            '200': {
              description: 'Basic service information',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      service: { type: 'string', example: 'tomato-live-api' },
                      version: { type: 'string', example: '0.1.0' },
                      status: { type: 'string', example: 'running' },
                      environment: { type: 'string', example: 'development' },
                      docs: { type: 'string', example: '/docs' },
                    },
                  },
                },
              },
            },
          },
        },
      },
      '/health': {
        get: {
          tags: ['System'],
          summary: 'Liveness probe',
          responses: {
            '200': {
              description: 'API process is alive',
              content: {
                'application/json': {
                  schema: {
                    type: 'object',
                    properties: {
                      status: { type: 'string', example: 'ok' },
                      service: { type: 'string', example: 'tomato-live-api' },
                      timestamp: { type: 'string', format: 'date-time' },
                      uptime: { type: 'integer', example: 10 },
                    },
                  },
                },
              },
            },
          },
        },
      },
      '/ready': {
        get: {
          tags: ['System'],
          summary: 'Dependency readiness probe',
          responses: {
            '200': {
              description: 'PostgreSQL and Redis are reachable',
            },
            '503': {
              description: 'One or more dependencies are unavailable',
            },
          },
        },
      },
      '/api/auth/login': {
        post: {
          tags: ['Auth'],
          summary: 'Authenticate credentialed account',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/LoginRequest' },
              },
            },
          },
          responses: {
            '200': {
              description: 'Authenticated successfully',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/LoginResponse' },
                },
              },
            },
            '400': { $ref: '#/components/responses/ValidationError' },
            '401': { $ref: '#/components/responses/UnauthorizedError' },
          },
        },
      },
      '/api/auth/me': {
        get: {
          tags: ['Auth'],
          summary: 'Get authenticated principal identity',
          security: [{ bearerAuth: [] }],
          responses: {
            '200': {
              description: 'Current authenticated user identity',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/AuthUser' },
                },
              },
            },
            '401': { $ref: '#/components/responses/UnauthorizedError' },
          },
        },
      },
      '/api/eval/actors': {
        post: {
          tags: ['Evaluation'],
          summary: 'Bulk create evaluation actors and issue JWTs',
          description:
            'Enabled only when ENABLE_EVAL_ACTORS=true; returns 404 when disabled. Does not require pre-existing authentication when enabled. Each created restaurant receives 3 default menu items. Compatibility extension: rider_capacity defaults to 2 when omitted, and harmless unknown metadata is stripped while protected identity/role fields are rejected.',
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/EvalActorsRequest' },
                example: {
                  riders: 100,
                  restaurants: 10,
                  customers: 300,
                  near: { lat: 25.61, lng: 85.12 },
                  rider_capacity: 2,
                },
              },
            },
          },
          responses: {
            '201': {
              description: 'Evaluation actors created and tokens issued',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/EvalActorsResponse' },
                  example: {
                    riders: [
                      {
                        id: '11111111-1111-4111-8111-111111111111',
                        token: '<jwt-token-placeholder>',
                        capacity: 2,
                      },
                    ],
                    restaurants: [
                      {
                        id: '22222222-2222-4222-8222-222222222222',
                        token: '<jwt-token-placeholder>',
                      },
                    ],
                    customers: [
                      {
                        id: '33333333-3333-4333-8333-333333333333',
                        token: '<jwt-token-placeholder>',
                      },
                    ],
                  },
                },
              },
            },
            '400': { $ref: '#/components/responses/ValidationError' },
            '404': {
              description: 'Returned when ENABLE_EVAL_ACTORS=false',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
          },
        },
      },
      '/api/restaurants/{id}/menu': {
        get: {
          tags: ['Restaurants'],
          summary: 'Get active menu items for a restaurant',
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              name: 'id',
              in: 'path',
              required: true,
              schema: { type: 'string', format: 'uuid' },
            },
          ],
          responses: {
            '200': {
              description: 'Active menu items with server-side prices in rupees',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/RestaurantMenuResponse' },
                },
              },
            },
            '400': { $ref: '#/components/responses/ValidationError' },
            '401': { $ref: '#/components/responses/UnauthorizedError' },
            '403': { $ref: '#/components/responses/ForbiddenError' },
            '404': {
              description: 'Restaurant not found',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
          },
        },
      },
      '/api/orders': {
        post: {
          tags: ['Orders'],
          summary: 'Create an order idempotently (CUSTOMER only)',
          description:
            'Creates a PLACED order with server-authoritative pricing. Discover valid menu_item_id and name values via GET /api/restaurants/{id}/menu (evaluation restaurants seed "Veg Thali", "Paneer Roll", and "Masala Chai"). Use the returned order.total as data.amount in POST /api/payments/webhook.',
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              name: 'Idempotency-Key',
              in: 'header',
              required: true,
              description:
                'Client-generated printable ASCII key (1-255 chars, no whitespace). Same customer + same key + same payload replays the current order (200); different payload returns 409 IDEMPOTENCY_CONFLICT.',
              schema: { type: 'string', minLength: 1, maxLength: 255 },
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/CreateOrderRequest' },
                examples: {
                  byMenuItemId: {
                    summary: 'Order by menu_item_id',
                    value: {
                      restaurant_id: '00000000-0000-4000-8000-000000000001',
                      items: [
                        { menu_item_id: '00000000-0000-4000-8000-000000000002', quantity: 2 },
                      ],
                      delivery_location: { lat: 25.612, lng: 85.123 },
                    },
                  },
                  byMenuItemName: {
                    summary: 'Order by evaluation menu item name',
                    value: {
                      restaurant_id: '00000000-0000-4000-8000-000000000001',
                      items: [
                        { name: 'Veg Thali', quantity: 1 },
                        { name: 'Masala Chai', quantity: 2 },
                      ],
                    },
                  },
                },
              },
            },
          },
          responses: {
            '201': {
              description: 'New order created in PLACED state',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/OrderResponse' },
                },
              },
            },
            '200': {
              description: 'Idempotent replay returning current order state',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/OrderResponse' },
                },
              },
            },
            '400': { $ref: '#/components/responses/ValidationError' },
            '401': { $ref: '#/components/responses/UnauthorizedError' },
            '403': { $ref: '#/components/responses/ForbiddenError' },
            '404': {
              description: 'Restaurant or menu item not found',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            '409': {
              description: 'Idempotency conflict or unavailable menu item',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
          },
        },
      },
      '/api/orders/{id}': {
        get: {
          tags: ['Orders'],
          summary: 'Get order details for authorized owner, assigned rider, or admin',
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              name: 'id',
              in: 'path',
              required: true,
              schema: { type: 'string', format: 'uuid' },
            },
          ],
          responses: {
            '200': {
              description: 'Order details',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/OrderResponse' },
                },
              },
            },
            '400': { $ref: '#/components/responses/ValidationError' },
            '401': { $ref: '#/components/responses/UnauthorizedError' },
            '403': { $ref: '#/components/responses/ForbiddenError' },
            '404': {
              description: 'Order not found',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
          },
        },
      },
      '/api/orders/{id}/status': {
        post: {
          tags: ['Orders'],
          summary: 'Transition order status through the role-guarded state machine',
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              name: 'id',
              in: 'path',
              required: true,
              schema: { type: 'string', format: 'uuid' },
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/UpdateOrderStatusRequest' },
              },
            },
          },
          responses: {
            '200': {
              description: 'Order transitioned or idempotent same-status repeat',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/OrderResponse' },
                },
              },
            },
            '400': { $ref: '#/components/responses/ValidationError' },
            '401': { $ref: '#/components/responses/UnauthorizedError' },
            '403': { $ref: '#/components/responses/ForbiddenError' },
            '404': {
              description: 'Order not found',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            '409': {
              description: 'Illegal transition, payment required, or assignment required',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
          },
        },
      },
      '/api/orders/{id}/track': {
        get: {
          tags: ['Orders'],
          summary:
            'Stream real-time order status, rider location, and dynamic ETA via Server-Sent Events (SSE)',
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              name: 'id',
              in: 'path',
              required: true,
              schema: { type: 'string', format: 'uuid' },
            },
            {
              name: 'Last-Event-ID',
              in: 'header',
              required: false,
              schema: { type: 'string' },
              description:
                'Optional reconnect hint; server always responds with an authoritative snapshot',
            },
          ],
          responses: {
            '200': {
              description:
                'SSE stream (events: snapshot, status, assigned, location, eta, offline, error)',
              content: {
                'text/event-stream': {
                  schema: { type: 'string' },
                },
              },
            },
            '400': { $ref: '#/components/responses/ValidationError' },
            '401': { $ref: '#/components/responses/UnauthorizedError' },
            '403': { $ref: '#/components/responses/ForbiddenError' },
            '404': {
              description: 'Order not found',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
          },
        },
      },
      '/api/payments/webhook': {
        post: {
          tags: ['Payments'],
          summary: 'Process signed payment webhook idempotently (HMAC-SHA256)',
          description:
            'Authenticated via X-Signature (t=<unix_seconds>,v1=<hex_hmac_sha256> over "<timestamp>.<exact_raw_body>") rather than JWT bearer tokens. Supports numeric or decimal-string amount interpreted by PAYMENT_AMOUNT_UNIT (default RUPEES). Duplicate authenticated events return 409.',
          parameters: [
            {
              name: 'X-Signature',
              in: 'header',
              required: true,
              description: 't=<unix seconds>,v1=<64-char hex HMAC-SHA256>',
              schema: {
                type: 'string',
                example:
                  't=1700000000,v1=0000000000000000000000000000000000000000000000000000000000000000',
              },
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/PaymentWebhookRequest' },
                example: {
                  id: 'evt_payment_001',
                  type: 'payment.succeeded',
                  data: {
                    order_id: '11111111-1111-4111-8111-111111111111',
                    amount: 530,
                  },
                },
              },
            },
          },
          responses: {
            '200': {
              description: 'Payment processed',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/PaymentWebhookResponse' },
                },
              },
            },
            '400': { $ref: '#/components/responses/ValidationError' },
            '401': {
              description: 'Invalid signature or expired timestamp',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            '404': {
              description: 'Target order not found',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            '409': {
              description: 'Duplicate event, event ID conflict, amount mismatch, or already paid',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            '413': {
              description: 'Webhook body exceeds 64 KB limit',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            '415': {
              description: 'Unsupported Content-Encoding on webhook body',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
          },
        },
      },
      '/api/riders/{id}/location': {
        post: {
          tags: ['Riders'],
          summary: 'Ingest latest rider GPS location (RIDER self only)',
          description:
            'Stores latest rider coordinates atomically in Redis GEO and refreshes the 60-second online freshness window using authoritative Redis TIME.',
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              name: 'id',
              in: 'path',
              required: true,
              schema: { type: 'string', format: 'uuid' },
            },
          ],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/RiderLocationRequest' },
                example: { lat: 25.61, lng: 85.12 },
              },
            },
          },
          responses: {
            '200': {
              description: 'Location accepted and rider marked online',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/RiderLocationResponse' },
                },
              },
            },
            '400': { $ref: '#/components/responses/ValidationError' },
            '401': { $ref: '#/components/responses/UnauthorizedError' },
            '403': { $ref: '#/components/responses/ForbiddenError' },
            '503': {
              description: 'Redis location service temporarily unavailable',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
          },
        },
      },
      '/api/riders/{id}/offers': {
        get: {
          tags: ['Riders'],
          summary: 'List active unexpired pending dispatch offers for the authenticated rider',
          description:
            'Authoritative read-only PostgreSQL query returning unexpired PENDING offers for READY orders belonging to the authenticated rider (ordered deterministically by expires_at ASC, offered_at ASC, id ASC). Independent of Redis availability.',
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              name: 'id',
              in: 'path',
              required: true,
              schema: { type: 'string', format: 'uuid' },
            },
          ],
          responses: {
            '200': {
              description: 'Active pending offers for the rider (empty array when none)',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/RiderPendingOffersResponse' },
                  example: {
                    offers: [
                      {
                        offer_id: '11111111-1111-4111-8111-111111111111',
                        order_id: '22222222-2222-4222-8222-222222222222',
                      },
                    ],
                  },
                },
              },
            },
            '400': { $ref: '#/components/responses/ValidationError' },
            '401': { $ref: '#/components/responses/UnauthorizedError' },
            '403': { $ref: '#/components/responses/ForbiddenError' },
            '503': {
              description:
                'Temporary database contention or timeout (DATABASE_CONTENTION); safe for the client to retry',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
          },
        },
      },
      '/api/riders/{id}/offers/{offerId}/accept': {
        post: {
          tags: ['Riders'],
          summary: 'Atomically accept a pending dispatch offer (RIDER self only)',
          description:
            'Transitions PENDING -> ACCEPTED atomically under Order -> DispatchOffer -> Rider lock ordering using PostgreSQL clock_timestamp(). Transfers rider reserved -> active_load without consuming an extra capacity slot. Idempotent for ACCEPTED and COMPLETED replays. Accepts empty body or {}. Independent of Redis availability.',
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              name: 'id',
              in: 'path',
              required: true,
              schema: { type: 'string', format: 'uuid' },
            },
            {
              name: 'offerId',
              in: 'path',
              required: true,
              schema: { type: 'string', format: 'uuid' },
            },
          ],
          requestBody: {
            required: false,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/AcceptOfferRequest' },
                example: {},
              },
            },
          },
          responses: {
            '200': {
              description: 'Offer accepted or idempotent replay of accepted/completed assignment',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/AcceptOfferResponse' },
                },
              },
            },
            '400': { $ref: '#/components/responses/ValidationError' },
            '401': { $ref: '#/components/responses/UnauthorizedError' },
            '403': { $ref: '#/components/responses/ForbiddenError' },
            '404': {
              description: 'Offer not found or belongs to another rider',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            '409': {
              description:
                'Offer expired (OFFER_EXPIRED — deadline passed, do not retry same offer), no longer active (OFFER_NOT_ACTIVE), or order not ready (ORDER_NOT_DISPATCHABLE)',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            '503': {
              description:
                'Temporary database lock contention or timeout (DATABASE_CONTENTION — database could not safely complete within the 2000ms wait budget; client may retry if offer is still valid)',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
          },
        },
      },
      '/api/support/ask': {
        post: {
          tags: ['Support'],
          summary: 'Ask AI customer support about an authorized order',
          description:
            'Authenticates CUSTOMER owner or ADMIN before retrieving order context or calling Gemini. Executes read-only server-bound tools (getOrderStatus, getRiderLocation, getEstimatedArrival, getOrderTimeline, getDelayReason), validates grounding against authoritative DB/Redis facts, and falls back deterministically if Gemini is disabled, rate-limited, timed out, or ungrounded.',
          security: [{ bearerAuth: [] }],
          requestBody: {
            required: true,
            content: {
              'application/json': {
                schema: { $ref: '#/components/schemas/SupportAskRequest' },
                example: {
                  order_id: '00000000-0000-4000-8000-000000000001',
                  question: 'Where is my order and why is it delayed?',
                },
              },
            },
          },
          responses: {
            '200': {
              description:
                'Database-grounded support response (from LLM or deterministic fallback)',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/SupportAskResponse' },
                },
              },
            },
            '400': { $ref: '#/components/responses/ValidationError' },
            '401': { $ref: '#/components/responses/UnauthorizedError' },
            '403': { $ref: '#/components/responses/ForbiddenError' },
            '404': {
              description: 'Order not found',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
            '429': {
              description:
                'Per-user support rate limit exceeded (default 20 requests per 60 seconds, configurable via AI_SUPPORT_RATE_LIMIT_MAX and AI_SUPPORT_RATE_LIMIT_WINDOW_SECONDS)',
              headers: {
                'Retry-After': {
                  description: 'Remaining rate-limit window in integer seconds (minimum 1)',
                  schema: { type: 'integer', minimum: 1 },
                },
              },
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ErrorResponse' },
                },
              },
            },
          },
        },
      },
      '/api/admin/delays': {
        get: {
          tags: ['Admin'],
          summary: 'List active orders with deterministic delay classifications (ADMIN only)',
          description:
            'Read-only bounded paginated view of active orders and their deterministic DelayReason classifications. counts_by_reason reflects page-level counts. Never calls Gemini or mutates orders.',
          security: [{ bearerAuth: [] }],
          parameters: [
            {
              name: 'page',
              in: 'query',
              required: false,
              schema: { type: 'integer', minimum: 1, default: 1 },
            },
            {
              name: 'page_size',
              in: 'query',
              required: false,
              schema: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
            },
          ],
          responses: {
            '200': {
              description: 'Paginated active orders with deterministic delay classifications',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/AdminDelaysResponse' },
                },
              },
            },
            '400': { $ref: '#/components/responses/ValidationError' },
            '401': { $ref: '#/components/responses/UnauthorizedError' },
            '403': { $ref: '#/components/responses/ForbiddenError' },
          },
        },
      },
    },
  };
}
