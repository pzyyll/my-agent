export type EventCenterProblem = {
  title?: string;
  detail?: string;
  type?: string;
  status?: number;
  instance?: string;
  request_id?: string;
  [key: string]: unknown;
};

export class EventCenterError extends Error {
  readonly status: number;
  readonly problem: EventCenterProblem;
  constructor(status: number, problem: EventCenterProblem, message?: string) {
    super(message ?? problem.detail ?? problem.title ?? `HTTP ${status}`);
    this.status = status;
    this.problem = problem;
  }
}

export class MissingConsumerIdError extends Error {
  readonly operation: string;
  constructor(operation: string) {
    super(`event-center: consumerId is required for ${operation}; configure it in the EventCenterClient constructor`);
    this.name = "MissingConsumerIdError";
    this.operation = operation;
  }
}

/** Refusal to write a rules filter to a server that may ignore it or only understands the retired multi-type format. */
export class SubscriptionRulesUnsupportedError extends Error {
  readonly operation: string;
  constructor(operation: string) {
    super(`event-center: server does not support single-type subscription rules; refusing ${operation} with filter.rules`);
    this.name = "SubscriptionRulesUnsupportedError";
    this.operation = operation;
  }
}
