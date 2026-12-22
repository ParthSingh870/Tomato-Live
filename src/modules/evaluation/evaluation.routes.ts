import { Router } from 'express';
import {
  createEvalActorsHandler,
  type EvaluationControllerOptions,
} from './evaluation.controller.js';

export function createEvaluationRouter(options?: EvaluationControllerOptions): Router {
  const router = Router();
  router.post('/actors', createEvalActorsHandler(options));
  return router;
}
