export interface ErrorResponseBody {
  error: {
    code: string;
    message: string;
    request_id: string;
    details?: unknown;
  };
}

export interface HealthResponseBody {
  status: 'ok';
  service: string;
  timestamp: string;
  uptime: number;
}

export type DependencyStatus = 'up' | 'down';

export interface ReadinessResponseBody {
  status: 'ready' | 'not_ready';
  dependencies: {
    postgres: DependencyStatus;
    redis: DependencyStatus;
  };
  timestamp: string;
}

export interface ServiceInfoResponseBody {
  service: string;
  version: string;
  status: 'running';
  environment: string;
  docs: string | null;
}
