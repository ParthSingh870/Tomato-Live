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

export interface ServiceInfoResponseBody {
  service: string;
  version: string;
  status: 'running';
  environment: string;
  docs: string | null;
}
