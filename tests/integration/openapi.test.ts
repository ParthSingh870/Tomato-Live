import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../../src/app.js';

interface OpenApiDoc {
  openapi: string;
  components: {
    securitySchemes: {
      bearerAuth: Record<string, unknown>;
    };
    schemas: {
      LoginRequest: {
        additionalProperties?: boolean;
        required?: string[];
      };
      EvalActorsRequest: {
        required?: string[];
        additionalProperties?: boolean;
        description?: string;
        properties: {
          rider_capacity?: { default?: number };
          near?: { additionalProperties?: boolean };
        };
      };
    };
  };
  paths: Record<string, unknown>;
}

describe('OpenAPI documentation endpoints', () => {
  it('GET /openapi.json returns valid OpenAPI 3.0.3 spec with input request semantics and no secrets', async () => {
    const app = createApp();
    const res = await request(app).get('/openapi.json');
    const doc = res.body as OpenApiDoc;

    expect(res.status).toBe(200);
    expect(doc.openapi).toBe('3.0.3');
    expect(doc.components.securitySchemes.bearerAuth).toMatchObject({
      type: 'http',
      scheme: 'bearer',
      bearerFormat: 'JWT',
    });

    const evalReq = doc.components.schemas.EvalActorsRequest;
    expect(evalReq.required ?? []).not.toContain('rider_capacity');
    expect(evalReq.properties.rider_capacity?.default).toBe(2);
    expect(evalReq.additionalProperties).not.toBe(false);
    expect(evalReq.properties.near?.additionalProperties).not.toBe(false);
    expect(evalReq.description).toContain('protected identity/privilege fields');

    // Strict login request schema stays strict
    expect(doc.components.schemas.LoginRequest.additionalProperties).toBe(false);

    const paths = Object.keys(doc.paths);
    expect(paths).toEqual(
      expect.arrayContaining([
        '/',
        '/health',
        '/ready',
        '/api/auth/login',
        '/api/auth/me',
        '/api/eval/actors',
        '/api/restaurants/{id}/menu',
        '/api/orders',
        '/api/orders/{id}',
        '/api/orders/{id}/status',
        '/api/payments/webhook',
        '/api/riders/{id}/location',
        '/api/riders/{id}/offers',
        '/api/riders/{id}/offers/{offerId}/accept',
      ]),
    );

    const riderLocOp = (
      doc.paths['/api/riders/{id}/location'] as {
        post: {
          security?: Array<Record<string, unknown>>;
          parameters?: Array<{ name: string; in: string; required?: boolean }>;
          responses: Record<string, unknown>;
        };
      }
    ).post;
    expect(riderLocOp.security).toEqual([{ bearerAuth: [] }]);
    expect(
      riderLocOp.parameters?.some((p) => p.name === 'id' && p.in === 'path' && p.required === true),
    ).toBe(true);
    expect(Object.keys(riderLocOp.responses)).toEqual(
      expect.arrayContaining(['200', '400', '401', '403', '503']),
    );

    const riderOffersOp = (
      doc.paths['/api/riders/{id}/offers'] as {
        get: { responses: Record<string, unknown> };
      }
    ).get;
    expect(Object.keys(riderOffersOp.responses)).toEqual(
      expect.arrayContaining(['200', '400', '401', '403', '503']),
    );

    const riderAcceptOp = (
      doc.paths['/api/riders/{id}/offers/{offerId}/accept'] as {
        post: { responses: Record<string, unknown> };
      }
    ).post;
    expect(Object.keys(riderAcceptOp.responses)).toEqual(
      expect.arrayContaining(['200', '400', '401', '403', '404', '409', '503']),
    );

    const riderLocSchema = (
      doc.components.schemas as Record<
        string,
        { allOf?: Array<{ anyOf?: Array<{ required?: string[] }> }>; description?: string }
      >
    )['RiderLocationRequest'];
    expect(riderLocSchema?.allOf).toHaveLength(2);
    expect(riderLocSchema?.allOf?.[0]?.anyOf).toEqual([
      { required: ['lat'] },
      { required: ['latitude'] },
    ]);
    expect(riderLocSchema?.allOf?.[1]?.anyOf).toEqual([
      { required: ['lng'] },
      { required: ['longitude'] },
    ]);

    const webhookOp = (
      doc.paths['/api/payments/webhook'] as {
        post: { security?: unknown; parameters?: Array<{ name: string; required?: boolean }> };
      }
    ).post;
    expect(webhookOp.security).toBeUndefined();
    expect(webhookOp.parameters?.some((p) => p.name === 'X-Signature' && p.required === true)).toBe(
      true,
    );

    const createOrderSchema = (doc.components.schemas as Record<string, { description?: string }>)[
      'CreateOrderRequest'
    ];
    expect(createOrderSchema?.description).toContain('restaurantId');
    expect(createOrderSchema?.description).toContain('Server-side DB pricing');

    const raw = JSON.stringify(res.body);
    expect(raw).not.toContain('tomato_user');
    expect(raw).not.toContain('JWT_SECRET');
    expect(raw).not.toContain('whsec_aiopen_r2_test');
  });

  it('GET /docs redirects or serves HTML, GET /docs/ returns 200 HTML, and Swagger UI assets load', async () => {
    const app = createApp();

    const docsRes = await request(app).get('/docs');
    expect([200, 301, 302]).toContain(docsRes.status);

    const docsSlashRes = await request(app).get('/docs/');
    expect(docsSlashRes.status).toBe(200);
    expect(docsSlashRes.headers['content-type']).toContain('text/html');
    expect(docsSlashRes.text).toContain('Swagger UI');

    const bundleRes = await request(app).get('/docs/swagger-ui-bundle.js');
    expect(bundleRes.status).toBe(200);

    const cssRes = await request(app).get('/docs/swagger-ui.css');
    expect(cssRes.status).toBe(200);
  });
});
