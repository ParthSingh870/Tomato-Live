import { Router, type Request, type Response } from 'express';
import helmet from 'helmet';
import swaggerUi from 'swagger-ui-express';
import { buildOpenApiDocument } from './openapi.spec.js';

export function createOpenApiRouter(): Router {
  const router = Router();
  const document = buildOpenApiDocument();

  const docsHelmet = helmet({
    contentSecurityPolicy: {
      directives: {
        ...helmet.contentSecurityPolicy.getDefaultDirectives(),
        'script-src': ["'self'", "'unsafe-inline'"],
        'style-src': ["'self'", "'unsafe-inline'"],
        'img-src': ["'self'", 'data:'],
      },
    },
  });

  router.get('/openapi.json', (_req: Request, res: Response) => {
    res.status(200).json(document);
  });

  router.use('/docs', docsHelmet, swaggerUi.serve, swaggerUi.setup(document));

  return router;
}
