import { Router } from 'express';
import { getHealth, getServiceInfo } from './health.controller.js';

export const healthRouter = Router();

healthRouter.get('/', getServiceInfo);
healthRouter.get('/health', getHealth);
