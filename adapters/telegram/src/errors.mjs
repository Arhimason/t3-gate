export class ApiError extends Error {
  constructor(service, status, retry = 0) {
    super(service + " HTTP " + status);
    Object.assign(this, { service, status, retry });
  }
}

export function permanent(e) {
  return e instanceof ApiError && e.status >= 400 && e.status < 500 &&
    e.status !== 408 && !(e.service === "Telegram" && e.status === 429);
}
